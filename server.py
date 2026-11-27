import argparse
from collections import Counter, defaultdict
from contextlib import closing
import json
import os
import secrets
import sqlite3
import smtplib
import ssl
import sys
import time
from threading import BoundedSemaphore, Lock, Thread
from email.message import EmailMessage

from accounts import Accounts, SESSION_SECONDS, normalized_email, search_name, utf8_length, valid_display_name
from ranking import leaderboard
from training import BANK as TRAINING_BANK, HISTORY_PAGE_SIZE, Training
from http.cookies import CookieError, SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

ROOT = Path(__file__).resolve().parent
QUESTIONS = json.loads((ROOT / "questions.json").read_text(encoding="utf-8"))
LESSONS = json.loads((ROOT / "lessons.json").read_text(encoding="utf-8"))
CHEMISTS = ("curie", "mendeleev", "lavoisier", "franklin")
ARENAS = ("cristais", "eletrolise", "estufa")
COUNTDOWN_SECONDS = 3
ROUND_SECONDS = 35
RESPONSE_SECONDS = 15
REVEAL_SECONDS = 7
BOTH_ANSWERED_REVEAL_SECONDS = 3
MAX_ROUNDS = 10
PRESENCE_SECONDS = 40
CONNECTION_GRACE = 5
SPECIAL_THRESHOLD = 3
HIT_DAMAGE = 25
SPECIAL_DAMAGE = 40
RNG = secrets.SystemRandom()
STATIC = {"/": ("index.html", "text/html"), "/style.css": ("style.css", "text/css"),
          "/game.js": ("game.js", "text/javascript"), "/arena.js": ("arena.js", "text/javascript"),
          "/practice.js": ("practice.js", "text/javascript"),
          "/study.js": ("study.js", "text/javascript")}


def history_timestamp(query, key):
    raw = query.get(key, [""])[0]
    if not raw:
        return None
    timestamp = int(raw)
    if abs(timestamp) > 8_640_000_000_000:
        raise ValueError
    return timestamp


def question_for(level, used):
    ids = [f"{level}:{i}" for i in range(len(QUESTIONS[level - 1]))]
    return RNG.choice([qid for qid in ids if qid not in used])


def question(qid, order=None):
    level, index = map(int, qid.split(":"))
    prompt, options, correct, *details = QUESTIONS[level - 1][index]
    if order is not None:
        options = [options[position] for position in order]
        correct = order.index(correct)
    return prompt, options, correct, *details


class Game:
    def __init__(self, path):
        self.path = path
        with closing(self.connect()) as db:
            db.executescript("""
                PRAGMA journal_mode = WAL;
                CREATE TABLE IF NOT EXISTS players (
                    token TEXT PRIMARY KEY, name TEXT NOT NULL, chemist TEXT NOT NULL,
                    seen REAL NOT NULL, ready REAL
                );
                CREATE TABLE IF NOT EXISTS matches (
                    id TEXT PRIMARY KEY, first TEXT NOT NULL REFERENCES players(token),
                    second TEXT NOT NULL REFERENCES players(token), data TEXT NOT NULL,
                    ended REAL, CHECK(first <> second)
                );
                CREATE INDEX IF NOT EXISTS first_matches ON matches(first, ended);
                CREATE INDEX IF NOT EXISTS second_matches ON matches(second, ended);
            """)
        self.accounts = Accounts(self.connect)
        self.training = Training(self.connect)
        with closing(self.connect()) as db:
            db.execute("""
                CREATE TABLE IF NOT EXISTS study_progress (
                    account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                    topic TEXT NOT NULL,
                    PRIMARY KEY (account, topic)
                )
            """)

    def connect(self):
        db = sqlite3.connect(self.path, timeout=5, isolation_level=None)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys = ON")
        return db

    def study_progress(self, account):
        with closing(self.connect()) as db:
            return [row["topic"] for row in db.execute(
                "SELECT topic FROM study_progress WHERE account=? ORDER BY topic", (account,)
            ) if row["topic"] in LESSONS]

    def set_study_progress(self, account, topic, completed):
        with closing(self.connect()) as db:
            if completed:
                db.execute("""
                    INSERT INTO study_progress (account, topic) VALUES (?, ?)
                    ON CONFLICT(account, topic) DO NOTHING
                """, (account, topic))
            else:
                db.execute("DELETE FROM study_progress WHERE account=? AND topic=?", (account, topic))

    def save(self, db, match):
        db.execute("UPDATE matches SET data=?, ended=? WHERE id=?",
                   (json.dumps(match), match.get("ended"), match["id"]))

    def advance(self, match, presence, now):
        stale = [now - last > PRESENCE_SECONDS for last in presence]
        if match["phase"] == "countdown":
            if now >= match["deadline"]:
                start = match["deadline"]
                match.update(phase="question", started=start, deadline=start + ROUND_SECONDS,
                             used=[question_for(1, [])], optionOrder=RNG.sample(range(4), 4))
            return
        if any(stale) and match["phase"] == "question":
            winner = None if all(stale) else stale.index(False)
            self.finish(match, winner, "disconnect", now)
        if match["phase"] == "question" and now >= match["deadline"]:
            self.resolve(match, now)
        if match["phase"] != "reveal" or now < match["deadline"]:
            return
        if self.result_locked(match):
            first, second = match["hp"]
            winner = None if first == second else int(second > first)
            self.finish(match, winner, "score", now)
        elif any(stale):
            winner = None if all(stale) else stale.index(False)
            self.finish(match, winner, "disconnect", now)
        else:
            match["round"] += 1
            match["level"] = min(len(QUESTIONS), match["level"] + int(any(match["result"]["correct"])))
            match["used"].append(question_for(match["level"], match["used"]))
            match.update(phase="question", deadline=now + ROUND_SECONDS, answers=[None, None],
                         result=None, optionOrder=RNG.sample(range(4), 4))

    @staticmethod
    def result_locked(match):
        return match["phase"] == "reveal" and (min(match["hp"]) <= 0 or match["round"] == MAX_ROUNDS)

    @staticmethod
    def finish(match, winner, reason, now):
        match.update(phase="finished", winner=winner, reason=reason, ended=now, deadline=None)

    @staticmethod
    def charge(match):
        return [total % SPECIAL_THRESHOLD for total in Game.scores(match)]

    @staticmethod
    def resolve(match, now):
        qid = match["used"][-1]
        order = match.get("optionOrder")
        _, _, correct, *_ = question(qid, order)
        hits = [answer == correct for answer in match["answers"]]
        specials = [hit and charge == SPECIAL_THRESHOLD - 1
                    for hit, charge in zip(hits, Game.charge(match))]
        damaged = None if hits[0] == hits[1] else hits.index(False)
        damage = 0
        finisher = None
        if damaged is not None:
            strength = SPECIAL_DAMAGE if specials[1 - damaged] else HIT_DAMAGE
            damage = min(strength, match["hp"][damaged])
            match["hp"][damaged] -= damage
            if match["hp"][damaged] == 0:
                attacker = 1 - damaged
                finisher = match["players"][attacker]["chemist"]
                specials[attacker] = False
        match["result"] = {"correct": hits, "damaged": damaged, "choices": match["answers"],
                           "specials": specials, "damage": damage, "finisher": finisher}
        match["log"].append({"question": qid, "optionOrder": order, **match["result"]})
        reveal_seconds = (BOTH_ANSWERED_REVEAL_SECONDS if None not in match["answers"] else REVEAL_SECONDS)
        match.update(phase="reveal", deadline=now + reveal_seconds)

    def pair(self, db, now):
        rows = db.execute("SELECT token,name,chemist FROM players WHERE ready IS NOT NULL AND seen>=? AND token IN (SELECT player FROM accounts)",
                          (now - PRESENCE_SECONDS,)).fetchall()
        RNG.shuffle(rows)
        for first, second in zip(rows[::2], rows[1::2]):
            tokens = (first["token"], second["token"])
            match = dict(id=secrets.token_hex(12), players=[
                dict(name=p["name"], chemist=p["chemist"]) for p in (first, second)
            ], arena=RNG.choice(ARENAS), hp=[100, 100], round=1, level=1, phase="countdown",
                deadline=now + COUNTDOWN_SECONDS, used=[], answers=[None, None],
                result=None, log=[])
            db.execute("INSERT INTO matches VALUES (?,?,?,?,NULL)",
                       (match["id"], *tokens, json.dumps(match)))
            db.execute("UPDATE players SET ready=NULL WHERE token IN (?,?)", tokens)

    def active_row(self, db, token):
        return db.execute("SELECT * FROM matches WHERE ended IS NULL AND (first=? OR second=?)",
                          (token, token)).fetchone()

    @staticmethod
    def cancel_countdown(db, match_id, tokens, now):
        db.execute("DELETE FROM matches WHERE id=?", (match_id,))
        for token in tokens:
            db.execute("UPDATE players SET ready=? WHERE token=? AND seen>=?",
                       (now, token, now - PRESENCE_SECONDS))

    def tick(self, db, now):
        db.execute("UPDATE players SET ready=NULL WHERE ready IS NOT NULL AND seen<?", (now - PRESENCE_SECONDS,))
        rows = db.execute("""
            SELECT m.data, m.first, m.second, a.seen AS seen_a, b.seen AS seen_b FROM matches m
            JOIN players a ON a.token=m.first JOIN players b ON b.token=m.second WHERE m.ended IS NULL
        """).fetchall()
        for row in rows:
            match = json.loads(row["data"])
            before = (match["phase"], match["round"])
            presence = (row["seen_a"], row["seen_b"])
            if match["phase"] == "countdown" and any(now - seen > PRESENCE_SECONDS for seen in presence):
                self.cancel_countdown(db, match["id"], (row["first"], row["second"]), now)
                continue
            self.advance(match, presence, now)
            if before != (match["phase"], match["round"]):
                self.save(db, match)

    @staticmethod
    def scores(match):
        return [sum(entry["correct"][side] for entry in match["log"]) for side in range(2)]

    @staticmethod
    def summary(match, side):
        review = []
        hits = errors = unanswered = streak = best = 0
        for entry in match["log"]:
            prompt, options, correct, _, topic, explanation = question(entry["question"], entry.get("optionOrder"))
            choice = entry["choices"][side]
            if entry["correct"][side]:
                hits += 1
                streak += 1
                best = max(best, streak)
            else:
                streak = 0
                unanswered += int(choice is None)
                errors += int(choice is not None)
            review.append({
                "prompt": prompt, "topic": topic, "explanation": explanation,
                "correct": {"letter": "ABCD"[correct], "text": options[correct]},
                "answer": None if choice is None else {"letter": "ABCD"[choice], "text": options[choice]},
            })
        return {"points": hits, "hits": hits, "errors": errors, "unanswered": unanswered,
                "accuracy": round(100 * hits / (hits + errors)) if hits + errors else None,
                "bestStreak": best, "review": review}

    @staticmethod
    def history_item(row, match, side):
        winner = match["winner"]
        return {"id": row["id"], "opponent": match["players"][1-side]["name"],
                "outcome": "Empate" if winner is None else ("Vitória" if winner == side else "Derrota"),
                "rounds": len(match["log"]), "ended": row["ended"]}

    def history_page(self, token, page, outcome, opponent="", since=None, until=None):
        page_size = 10
        with closing(self.connect()) as db:
            db.create_function("search_name", 1, search_name, deterministic=True)
            rows = db.execute("""
                WITH duels AS (
                    SELECT *, second=? AS side, json_extract(data, '$.winner') AS winner
                    FROM matches WHERE ended IS NOT NULL AND (first=? OR second=?)
                      AND (? IS NULL OR ended>=?) AND (? IS NULL OR ended<?)
                )
                SELECT * FROM duels WHERE (?='' OR ?=CASE
                    WHEN winner IS NULL THEN 'draw'
                    WHEN winner=side THEN 'win'
                    ELSE 'loss' END)
                  AND (?='' OR instr(search_name(json_extract(data, CASE
                       WHEN side=0 THEN '$.players[1].name' ELSE '$.players[0].name' END)), ?) > 0)
                ORDER BY ended DESC, id DESC LIMIT ? OFFSET ?
            """, (token, token, token, since, since, until, until, outcome, outcome, opponent, search_name(opponent),
                  page_size + 1, (page - 1) * page_size)).fetchall()
        return {"items": [self.history_item(row, json.loads(row["data"]), row["side"])
                          for row in rows[:page_size]], "hasNext": len(rows) > page_size}

    def snapshot(self, db, token, now):
        profile = db.execute("SELECT name, chemist, ready FROM players WHERE token=?", (token,)).fetchone()
        row = self.active_row(db, token)
        if not row and profile["ready"] is None:
            row = db.execute("""SELECT * FROM matches WHERE ended>? AND (first=? OR second=?)
                                ORDER BY ended DESC LIMIT 1""", (now - 900, token, token)).fetchone()
        history = []
        missed_topics = Counter()
        for item in db.execute("""SELECT * FROM matches WHERE ended IS NOT NULL AND (first=? OR second=?)
                                  ORDER BY ended DESC, id DESC LIMIT 10""", (token, token)):
            old = json.loads(item["data"])
            side = int(item["second"] == token)
            missed_topics.update(question(entry["question"])[4] for entry in old["log"]
                                 if entry["choices"][side] is not None and not entry["correct"][side])
            history.append(self.history_item(item, old, side))
        state = {"profile": {"name": profile["name"], "chemist": profile["chemist"]},
                 "ready": profile["ready"] is not None, "now": now, "history": history, "match": None,
                 "reviewTopics": [{"topic": topic, "misses": count} for topic, count in missed_topics.most_common(3)],
                 "rules": {"rounds": MAX_ROUNDS, "roundSeconds": ROUND_SECONDS, "responseSeconds": RESPONSE_SECONDS,
                           "specialThreshold": SPECIAL_THRESHOLD, "hitDamage": HIT_DAMAGE, "specialDamage": SPECIAL_DAMAGE},
                 "online": db.execute("SELECT COUNT(*) FROM players JOIN accounts ON accounts.player=players.token WHERE seen>=?",
                                      (now - PRESENCE_SECONDS,)).fetchone()[0]}
        if row:
            match = json.loads(row["data"])
            side = int(row["second"] == token)
            public = {key: match[key] for key in ("id", "players", "arena", "hp", "round", "level", "phase", "deadline", "result")}
            public["scores"] = self.scores(match)
            public["resultLocked"] = self.result_locked(match)
            if match["phase"] != "finished":
                seen = {item["token"]: item["seen"] for item in
                        db.execute("SELECT token,seen FROM players WHERE token IN (?,?)", (row["first"], row["second"]))}
                public["connections"] = [now - seen[token] <= CONNECTION_GRACE for token in (row["first"], row["second"])]
            public["charge"] = self.charge(match)
            public["specialThreshold"] = SPECIAL_THRESHOLD
            public["side"] = side
            public["answered"] = [choice is not None for choice in match["answers"]]
            public["choice"] = match["answers"][side]
            if match["phase"] == "finished":
                public.update(self.result_details(match, side))
            elif match["phase"] != "countdown":
                prompt, options, correct, number, *_ = question(match["used"][-1], match.get("optionOrder"))
                public.update(prompt=prompt, options=options, number=number)
                if match["phase"] == "reveal":
                    public.update(correct=correct)
            state["match"] = public
        return state

    def result_details(self, match, side):
        started = match.get("started")
        return {"players": match["players"], "scores": self.scores(match), "side": side,
                "winner": match["winner"], "reason": match["reason"], "summary": self.summary(match, side),
                "duration": max(0, round(match["ended"] - started)) if started is not None else None}

    def player_profile(self, token):
        with closing(self.connect()) as db:
            profile = db.execute("SELECT name, chemist FROM players WHERE token=?", (token,)).fetchone()
            if profile is None:
                return None
            wins = losses = draws = 0
            totals = Counter()
            by_topic = defaultdict(Counter)
            for row in db.execute("""SELECT second, data FROM matches WHERE ended IS NOT NULL
                                      AND (first=? OR second=?)""", (token, token)):
                match = json.loads(row["data"])
                side = int(row["second"] == token)
                winner = match["winner"]
                wins += int(winner == side)
                losses += int(winner is not None and winner != side)
                draws += int(winner is None)
                for entry in match["log"]:
                    if entry["correct"][side]:
                        outcome = "hits"
                    elif entry["choices"][side] is None:
                        outcome = "unanswered"
                    else:
                        outcome = "errors"
                    totals[outcome] += 1
                    by_topic[question(entry["question"])[4]][outcome] += 1
        hits, errors = totals["hits"], totals["errors"]
        topics = [{"topic": topic, **{key: counts[key] for key in ("hits", "errors", "unanswered")}}
                  for topic, counts in sorted(by_topic.items())]
        return {"name": profile["name"], "chemist": profile["chemist"], "wins": wins,
                "losses": losses, "draws": draws, "points": hits, "errors": errors,
                "unanswered": totals["unanswered"],
                "accuracy": round(100 * hits / (hits + errors)) if hits + errors else None,
                "topics": topics}

    def history_result(self, token, match_id):
        with closing(self.connect()) as db:
            row = db.execute("""SELECT * FROM matches WHERE id=? AND ended IS NOT NULL
                                AND (first=? OR second=?)""", (match_id, token, token)).fetchone()
        if row is None:
            return None
        return self.result_details(json.loads(row["data"]), int(row["second"] == token))

    def request(self, token, action, payload):
        db = self.connect()
        try:
            db.execute("BEGIN IMMEDIATE")
            now = time.time()
            db.execute("UPDATE players SET seen=? WHERE token=?", (now, token))
            self.tick(db, now)
            row = self.active_row(db, token)
            error = None
            if action == "/api/ready":
                if row:
                    error = "Você já está em um duelo."
                else:
                    chemist = payload.get("chemist")
                    if chemist not in CHEMISTS:
                        error = "Escolha um químico válido."
                    else:
                        db.execute("UPDATE players SET chemist=?, ready=? WHERE token=?", (chemist, now, token))
            elif action == "/api/cancel":
                if row and json.loads(row["data"])["phase"] == "countdown":
                    opponent = row["first"] if row["second"] == token else row["second"]
                    self.cancel_countdown(db, row["id"], (opponent,), now)
                elif row:
                    error = "O duelo já começou."
                db.execute("UPDATE players SET ready=NULL WHERE token=?", (token,))
            elif action in ("/api/answer", "/api/leave"):
                if not row or payload.get("id") != row["id"]:
                    error = "Este duelo já terminou."
                else:
                    match = json.loads(row["data"])
                    side = int(row["second"] == token)
                    if action == "/api/leave":
                        if match["phase"] == "countdown":
                            error = "Cancele a prontidão antes de iniciar o duelo."
                        elif self.result_locked(match):
                            error = "O resultado do duelo já foi definido."
                        else:
                            self.finish(match, 1 - side, "forfeit", now)
                            self.save(db, match)
                    else:
                        choice = payload.get("choice")
                        if type(choice) is not int or not 0 <= choice < 4:
                            error = "Escolha uma das quatro alternativas."
                        elif (match["phase"] != "question" or type(payload.get("round")) is not int
                              or payload["round"] != match["round"]
                              or match["answers"][side] is not None):
                            error = "A resposta desta rodada já foi encerrada."
                        else:
                            match["answers"][side] = choice
                            if None in match["answers"]:
                                match["deadline"] = now + RESPONSE_SECONDS
                            else:
                                self.resolve(match, now)
                            self.save(db, match)
            self.pair(db, now)
            state = self.snapshot(db, token, now)
            db.commit()
            return token, state, error
        finally:
            db.close()


def public_origin(value):
    try:
        origin = urlsplit(value)
        if (origin.scheme in ("http", "https") and origin.hostname and origin.username is None
                and origin.port != 0 and origin.path in ("", "/") and not origin.query and not origin.fragment
                and not any(char.isspace() for char in value)):
            port = origin.port
            host = origin.hostname
            if ":" in host:
                host = f"[{host}]"
            if port is not None and port != (443 if origin.scheme == "https" else 80):
                host += f":{port}"
            return f"{origin.scheme}://{host}"
    except ValueError:
        pass
    raise argparse.ArgumentTypeError("Informe uma origem HTTP(S), por exemplo https://arena.exemplo.com.")


def smtp_sender(origin):
    host = os.environ.get("REACAO_SMTP_HOST")
    sender = os.environ.get("REACAO_SMTP_FROM")
    if not host or not sender or not origin.startswith("https://"):
        return None
    port = int(os.environ.get("REACAO_SMTP_PORT", "465"))
    username = os.environ.get("REACAO_SMTP_USER")
    password = os.environ.get("REACAO_SMTP_PASSWORD", "")

    def send(email, token):
        message = EmailMessage()
        message["From"] = sender
        message["To"] = email
        message["Subject"] = "Redefinição de senha da Arena Atômica"
        message.set_content("Abra o link abaixo para redefinir sua senha em até 30 minutos.\n\n"
                            f"{origin}/#redefinir={token}\n\n"
                            "Se você não fez esta solicitação, ignore este e-mail.")
        with smtplib.SMTP_SSL(host, port, timeout=8, context=ssl.create_default_context()) as smtp:
            if username:
                smtp.login(username, password)
            smtp.send_message(message)

    return send


class Server(ThreadingHTTPServer):
    next_tick = 0
    origin = ""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.auth_attempts = {}
        self.auth_lock = Lock()
        self.auth_workers = BoundedSemaphore(4)
        self.reset_workers = BoundedSemaphore(2)
        self.send_reset = None

    def allow_auth(self, address):
        window = int(time.monotonic() // 60)
        with self.auth_lock:
            if self.auth_attempts and next(iter(self.auth_attempts.values()))[0] != window:
                self.auth_attempts.clear()
            _, count = self.auth_attempts.get(address, (window, 0))
            if count >= 15 or (address not in self.auth_attempts and len(self.auth_attempts) >= 1024):
                return False
            self.auth_attempts[address] = (window, count + 1)
            return True

    def queue_reset(self, email, now):
        if not self.reset_workers.acquire(blocking=False):
            return False

        def deliver():
            try:
                token = self.game.accounts.request_reset(email, now)
                if token:
                    self.send_reset(email, token)
            except (OSError, ValueError, sqlite3.Error):
                print("Falha ao enviar e-mail de recuperação.", file=sys.stderr)
            finally:
                self.reset_workers.release()

        Thread(target=deliver, daemon=True).start()
        return True

    def service_actions(self):
        if time.monotonic() < self.next_tick:
            return
        self.next_tick = time.monotonic() + 2
        with closing(self.game.connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            self.game.tick(db, time.time())
            db.commit()


class Handler(BaseHTTPRequestHandler):
    timeout = 10

    def respond(self, code, data, content_type, cookie=None):
        self.send_response(code)
        self.send_header("Content-Type", content_type + "; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "same-origin")
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
        if cookie is not None:
            secure = "; Secure" if self.server.origin.startswith("https://") else ""
            self.send_header("Set-Cookie",
                             f"reacao_session={cookie}; Path=/; HttpOnly; SameSite=Lax; Max-Age={SESSION_SECONDS if cookie else 0}{secure}")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        route = self.path.split("?")[0]
        if route == "/api/state":
            self.api(route, {})
        elif route == "/api/profile":
            account = self.account()
            profile = self.server.game.player_profile(account["player"]) if account else None
            if profile is None:
                self.send_error(404)
            else:
                self.respond(200, json.dumps(profile).encode("utf-8"), "application/json")
        elif route == "/api/ranking":
            account = self.account()
            if account is None:
                self.json(401, {"error": "Entre na sua conta para ver o ranking."})
                return
            try:
                query = parse_qs(self.path.partition("?")[2], max_num_fields=10)
                period = query.get("period", ["all"])[0]
                days = {"all": None, "7": 7, "30": 30}[period]
                name = query.get("name", [""])[0].strip()
                if len(name) > 48 or (name and not name.isprintable()):
                    raise ValueError
            except (KeyError, ValueError):
                self.json(400, {"error": "Período ou nome inválido."})
                return
            since = None if days is None else time.time() - days * 86400
            with closing(self.server.game.connect()) as db:
                ranking = leaderboard(db, account["player"], len(QUESTIONS), since, name)
            self.json(200, ranking)
        elif route == "/api/dashboard":
            account = self.account()
            if account is None:
                self.json(401, {"error": "Entre na sua conta para ver seu progresso."})
                return
            game = self.server.game
            with closing(game.connect()) as db:
                training = game.training.totals(db, account["id"])
            self.json(200, {"training": training,
                            "study": {"completed": len(game.study_progress(account["id"])), "total": len(LESSONS)}})
        elif route == "/api/study":
            account = self.account()
            self.json(200, {"lessons": LESSONS,
                            "practiceTopics": list(TRAINING_BANK),
                            "completed": self.server.game.study_progress(account["id"]) if account else []})
        elif route == "/api/training":
            self.training_api("overview")
        elif route == "/api/training/history":
            self.training_api("history")
        elif route.startswith("/api/training/results/"):
            self.training_api("result", route.removeprefix("/api/training/results/"))
        elif route == "/api/history":
            account = self.account()
            if account is None:
                self.json(401, {"error": "Entre na sua conta para continuar."})
                return
            try:
                query = parse_qs(self.path.partition("?")[2], max_num_fields=10)
                page = int(query.get("page", ["1"])[0])
                outcome = query.get("outcome", [""])[0]
                opponent = query.get("opponent", [""])[0].strip()
                since = history_timestamp(query, "since")
                until = history_timestamp(query, "until")
                if since is not None and until is not None and since >= until:
                    raise ValueError
                if (not 1 <= page <= (2**63 - 1) // 10 or outcome not in ("", "win", "loss", "draw")
                        or len(opponent) > 48 or (opponent and not opponent.isprintable())):
                    raise ValueError
            except ValueError:
                self.json(400, {"error": "Página, resultado, nome ou período inválido."})
                return
            self.json(200, self.server.game.history_page(account["player"], page, outcome, opponent, since, until))
        elif route.startswith("/api/history/"):
            account = self.account()
            result = self.server.game.history_result(account["player"], route.removeprefix("/api/history/")) if account else None
            if result is None:
                self.send_error(404)
            else:
                self.respond(200, json.dumps(result).encode("utf-8"), "application/json")
        elif route in STATIC:
            filename, kind = STATIC[route]
            self.respond(200, (ROOT / filename).read_bytes(), kind)
        else:
            self.send_error(404)

    def do_POST(self):
        if self.path not in ("/api/ready", "/api/cancel", "/api/answer", "/api/leave",
                             "/api/auth/register", "/api/auth/login", "/api/auth/logout",
                             "/api/auth/forgot", "/api/auth/reset", "/api/profile",
                             "/api/training/start", "/api/training/answer", "/api/study"):
            self.send_error(404)
            return
        if not self.can_write():
            self.send_error(403)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if self.headers.get_content_type() != "application/json" or not 0 < length <= 4096:
                raise ValueError
            body = self.rfile.read(length)
            if len(body) != length:
                raise ValueError
            payload = json.loads(body)
            if not isinstance(payload, dict):
                raise ValueError
        except TimeoutError:
            self.send_error(408)
            return
        except (ValueError, RecursionError):
            self.send_error(400)
            return
        if self.path.startswith("/api/auth/"):
            self.auth(self.path.rsplit("/", 1)[1], payload)
        elif self.path.startswith("/api/training/"):
            self.training_api(self.path.rsplit("/", 1)[1], payload)
        elif self.path == "/api/study":
            self.save_study_progress(payload)
        elif self.path == "/api/profile":
            account = self.account()
            if account is None:
                self.json(401, {"error": "Entre na sua conta para continuar."})
                return
            name = payload.get("name")
            if not valid_display_name(name):
                self.json(400, {"error": "Informe um nome de exibição de 2 a 24 caracteres."})
                return
            with closing(self.server.game.connect()) as db:
                db.execute("UPDATE players SET name=? WHERE token=?", (name.strip(), account["player"]))
            self.json(200, {"name": name.strip()})
        else:
            self.api(self.path, payload)

    def save_study_progress(self, payload):
        account = self.account()
        if account is None:
            self.json(401, {"error": "Entre na sua conta para salvar seu progresso."})
            return
        topic, completed = payload.get("topic"), payload.get("completed")
        if not isinstance(topic, str) or topic not in LESSONS or type(completed) is not bool:
            self.json(400, {"error": "Aula ou estado inválido."})
            return
        self.server.game.set_study_progress(account["id"], topic, completed)
        self.json(200, {"topic": topic, "completed": completed})

    def training_api(self, action, payload=None):
        account = self.account()
        if account is None:
            self.json(401, {"error": "Entre na sua conta para continuar."})
            return
        training = self.server.game.training
        if action == "overview":
            self.json(200, training.overview(account["id"]))
        elif action == "history":
            try:
                query = parse_qs(self.path.partition("?")[2], max_num_fields=10)
                page = int(query.get("page", ["1"])[0])
                mode = query.get("mode", [""])[0]
                if not 1 <= page <= (2**63 - 1) // HISTORY_PAGE_SIZE or mode not in ("", "exam", "practice", "review"):
                    raise ValueError
            except ValueError:
                self.json(400, {"error": "Página ou modo inválido."})
                return
            self.json(200, training.history(account["id"], page, mode))
        elif action == "result":
            self.json(*training.result(account["id"], payload))
        elif action == "start":
            self.json(*training.start(account["id"], payload))
        else:
            self.json(*training.answer(account["id"], payload))

    def can_write(self):
        if self.headers.get("Sec-Fetch-Site") == "cross-site":
            return False
        origin = self.headers.get("Origin")
        if origin is None:
            return True
        try:
            return public_origin(origin) == (self.server.origin or public_origin("http://" + self.headers.get("Host", "")))
        except argparse.ArgumentTypeError:
            return False

    def cookie(self, name):
        cookies = SimpleCookie()
        try:
            cookies.load(self.headers.get("Cookie", ""))
        except CookieError:
            return ""
        cookie = cookies.get(name)
        return cookie.value if cookie else ""

    def account(self):
        return self.server.game.accounts.resolve(self.cookie("reacao_session"), time.time())

    def json(self, status, payload, cookie=None):
        self.respond(status, json.dumps(payload).encode("utf-8"), "application/json", cookie)

    def auth(self, action, payload):
        accounts = self.server.game.accounts
        now = time.time()
        current = self.cookie("reacao_session")
        if action == "logout":
            accounts.logout(current, now)
            self.json(200, {}, "")
            return
        if not self.server.allow_auth(self.client_address[0]):
            self.json(429, {"error": "Muitas tentativas. Aguarde um minuto e tente novamente."})
            return
        if action == "forgot":
            email = normalized_email(payload.get("email"))
            if email is None:
                self.json(400, {"error": "Informe um e-mail válido."})
            elif self.server.send_reset is None:
                self.json(503, {"error": "A recuperação por e-mail está indisponível."})
            elif not self.server.queue_reset(email, now):
                self.json(503, {"error": "Tente novamente em instantes."})
            else:
                self.json(200, {"message": "Se houver uma conta com esse e-mail, você receberá um link."})
            return
        if not self.server.auth_workers.acquire(blocking=False):
            self.json(503, {"error": "Há muitas solicitações em andamento. Tente novamente."})
            return
        try:
            if action == "reset":
                password = payload.get("password")
                if not utf8_length(password, 256) or len(password) < 12 or password != payload.get("confirmation"):
                    self.json(400, {"error": "Use pelo menos 12 caracteres e confirme a nova senha."})
                elif not accounts.reset_password(payload.get("token"), password, now):
                    self.json(400, {"error": "O link é inválido ou expirou."})
                else:
                    self.json(200, {"message": "Senha redefinida. Entre com a nova senha."})
                return
            if action == "register":
                token, error = accounts.register(payload, self.cookie("reacao"), now)
                if error:
                    self.json(400, error)
                    return
            else:
                token = accounts.login(payload, now)
                if token is None:
                    self.json(401, {"error": "E-mail ou senha incorretos."})
                    return
        finally:
            self.server.auth_workers.release()
        if current:
            accounts.logout(current, now)
        self.json(200, {}, token)

    def api(self, route, payload):
        account = self.account()
        if account is None:
            if route == "/api/state":
                available = self.server.game.accounts.can_claim(self.cookie("reacao"))
                self.json(200, {"authenticated": False, "legacyAvailable": available})
            else:
                self.json(401, {"error": "Entre na sua conta para continuar."})
            return

        _, state, error = self.server.game.request(account["player"], route, payload)
        state.update(authenticated=True, account={key: account[key] for key in ("id", "email", "created")})
        if error:
            state["error"] = error
        self.json(409 if error else 200, state)

    def log_request(self, code="-", size="-"):
        if self.path != "/api/state" or code != 200:
            super().log_request(code, size)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--db", default=os.environ.get("REACAO_DB", str(ROOT / "reacao.sqlite3")))
    parser.add_argument("--public-origin", type=public_origin, default=os.environ.get("REACAO_PUBLIC_ORIGIN") or None)
    args = parser.parse_args()
    server = Server((args.host, args.port), Handler)
    server.game = Game(args.db)
    server.origin = args.public_origin or ""
    server.send_reset = smtp_sender(server.origin)
    print(f"Reação! na porta {server.server_port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        server.server_close()
