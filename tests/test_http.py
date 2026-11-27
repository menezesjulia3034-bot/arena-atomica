import http.client
import json
import tempfile
import threading
import unittest
from contextlib import closing
from pathlib import Path
from queue import Queue
from unittest.mock import patch

import server


class QuietHandler(server.Handler):
    def log_request(self, code="-", size="-"):
        pass

    def log_error(self, message, *args):
        pass


class HttpTest(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.app = server.Server(("127.0.0.1", 0), QuietHandler)
        self.app.game = server.Game(Path(directory) / "http.sqlite3")
        thread = threading.Thread(target=self.app.serve_forever, kwargs={"poll_interval": 0.02})
        thread.start()

        def stop():
            self.app.shutdown()
            thread.join()
            self.app.server_close()

        self.addCleanup(stop)

    def request(self, method, path, body=None, **headers):
        host, port = self.app.server_address
        connection = http.client.HTTPConnection(host, port, timeout=2)
        try:
            connection.request(method, path, body, headers)
            response = connection.getresponse()
            return response.status, dict(response.getheaders()), response.read()
        finally:
            connection.close()

    def post(self, path, data, **headers):
        return self.request("POST", path, json.dumps(data),
                            **{"Content-Type": "application/json", **headers})

    password = "test-passphrase-solo"

    def register(self, email, name="Marie", **headers):
        return self.post("/api/auth/register", {
            "name": name, "email": email, "password": self.password, "confirmation": self.password,
        }, **headers)

    def session(self, email, name="Marie"):
        status, headers, _ = self.register(email, name)
        self.assertEqual(status, 200)
        return headers["Set-Cookie"].split(";")[0]

    def test_identity_survives_login_and_revokes_only_the_current_session(self):
        for _ in range(2):
            status, headers, body = self.request("GET", "/api/state")
            self.assertEqual(status, 200)
            self.assertNotIn("Set-Cookie", headers)
            self.assertFalse(json.loads(body)["authenticated"])
        with self.app.game.connect() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM players").fetchone()[0], 0)
        self.assertEqual(self.post("/api/ready", {"chemist": "curie"})[0], 401)
        one = self.session("MARIE@example.com")
        duplicate_status, _, duplicate_body = self.register("marie@example.com")
        self.assertEqual(duplicate_status, 400)
        self.assertIn("email", json.loads(duplicate_body)["fieldErrors"])
        self.assertEqual(self.post("/api/auth/login", {"email": "marie@example.com", "password": "errada"})[0], 401)
        _, headers, _ = self.post("/api/auth/login", {"email": "marie@example.com", "password": self.password})
        two = headers["Set-Cookie"].split(";")[0]
        self.assertNotEqual(one, two)
        state = lambda cookie: json.loads(self.request("GET", "/api/state", Cookie=cookie)[2])
        self.assertEqual(state(one)["account"], state(two)["account"])
        _, headers, _ = self.post("/api/auth/logout", {}, Cookie=one)
        self.assertIn("Max-Age=0", headers["Set-Cookie"])
        self.assertFalse(state(one)["authenticated"])
        self.assertTrue(state(two)["authenticated"])

    def test_profile_name_update_survives_login(self):
        path = "/api/profile"
        cookie = self.session("marie@example.com")
        self.assertEqual(self.post(path, {"name": "Nova Marie"})[0], 401)
        for name in (" ", "Ma\nrie", 42, "M" * 25):
            self.assertEqual(self.post(path, {"name": name}, Cookie=cookie)[0], 400)
        original = json.loads(self.request("GET", "/api/state", Cookie=cookie)[2])["account"]
        self.assertEqual(self.post(path, {"name": "  Nova Marie  "}, Cookie=cookie)[0], 200)
        _, headers, _ = self.post("/api/auth/login", {"email": "marie@example.com", "password": self.password})
        second = headers["Set-Cookie"].split(";")[0]
        state = json.loads(self.request("GET", "/api/state", Cookie=second)[2])
        self.assertEqual(state["account"], original)
        self.assertEqual(state["profile"]["name"], "Nova Marie")

    def test_history_paginates_and_filters_from_each_players_perspective(self):
        marie = self.session("marie@example.com")
        rosa = self.session("rosa@example.com", "Rosa")
        other = self.session("other@example.com", "Outra")
        path = "/api/history"
        self.assertEqual(self.request("GET", path)[0], 401)
        for query in ("page=0", "page=" + "9" * 30, "outcome=invalid", "opponent=" + "a" * 49,
                      "since=texto", "since=10&until=10", "until=" + "9" * 30):
            self.assertEqual(self.request("GET", f"{path}?{query}", Cookie=marie)[0], 400)
        with closing(self.app.game.connect()) as db:
            first, second = [db.execute("SELECT player FROM accounts WHERE email=?", (email,)).fetchone()[0]
                             for email in ("marie@example.com", "rosa@example.com")]
            for index in range(12):
                match = {"winner": index % 2, "players": [{"name": "Marie"}, {"name": "Rosa"}], "log": []}
                db.execute("INSERT INTO matches VALUES (?, ?, ?, ?, ?)",
                           (str(index), first, second, json.dumps(match), index))
            db.execute("INSERT INTO matches VALUES ('draw', ?, ?, ?, 12)",
                       (first, second, json.dumps(dict(match, winner=None, players=[{"name": "Marie"}, {"name": "Júlia"}]))))

        def history(cookie, query=""):
            status, _, body = self.request("GET", path + query, Cookie=cookie)
            self.assertEqual(status, 200)
            return json.loads(body)

        page_one = history(marie)
        page_two = history(marie, "?page=2")
        self.assertTrue(page_one["hasNext"])
        self.assertFalse(page_two["hasNext"])
        self.assertEqual([row["id"] for row in page_one["items"] + page_two["items"]],
                         ["draw"] + [str(index) for index in reversed(range(12))])
        for cookie, winner in ((marie, 0), (rosa, 1)):
            self.assertEqual([row["id"] for row in history(cookie, "?outcome=win")["items"]],
                             [str(index) for index in reversed(range(winner, 12, 2))])
            self.assertEqual(len(history(cookie, "?outcome=loss")["items"]), 6)
            self.assertEqual([row["id"] for row in history(cookie, "?outcome=draw")["items"]], ["draw"])
        self.assertEqual([row["id"] for row in history(marie, "?opponent=JULIA&outcome=draw")["items"]], ["draw"])
        self.assertEqual(history(marie, "?opponent=JULIA&outcome=win")["items"], [])
        self.assertEqual(len(history(marie, "?opponent=ros")["items"]), 10)
        self.assertEqual(len(history(marie, "?opponent=ros&page=2")["items"]), 2)
        self.assertEqual(len(history(rosa, "?opponent=marie&page=2")["items"]), 3)
        self.assertEqual(history(marie, "?opponent=%25")["items"], [])
        self.assertEqual([row["id"] for row in history(marie, "?since=10&until=12")["items"]], ["11", "10"])
        self.assertEqual([row["id"] for row in history(marie, "?since=0&until=1")["items"]], ["0"])
        self.assertEqual([row["id"] for row in history(marie, "?since=12&outcome=draw&opponent=julia")["items"]], ["draw"])
        self.assertEqual(history(other), {"items": [], "hasNext": False})

    def test_ranking_scores_and_applies_all_tiebreaks(self):
        path = "/api/ranking"
        cookie = self.session("marie@example.com", "Marie")
        for name in ("Rosa", "Davi", "Ana"):
            self.session(name.lower() + "@example.com", name)
        self.assertEqual(self.request("GET", path)[0], 401)
        self.assertEqual(self.request("GET", path + "?period=365", Cookie=cookie)[0], 400)
        self.assertEqual(self.request("GET", path + "?name=" + "a" * 49, Cookie=cookie)[0], 400)
        with closing(self.app.game.connect()) as db:
            players = {row["name"]: row["player"] for row in db.execute(
                "SELECT name, player FROM accounts JOIN players ON player=token"
            )}

            def duel(id, first, second, winner, rounds=(), ended=1):
                db.execute("INSERT INTO matches VALUES (?, ?, ?, ?, ?)",
                           (id, players[first], players[second], json.dumps({"winner": winner, "log": rounds, "phase": "countdown",
                                                                 "round": 1, "deadline": 10**12, "id": id}), ended))

            def ranking(query=""):
                status, _, body = self.request("GET", path + query, Cookie=cookie)
                self.assertEqual(status, 200)
                entries = json.loads(body)["entries"]
                self.assertFalse(any("token" in item or "email" in item for item in entries))
                return entries

            hard = {"question": "3:0", "correct": [True, False]}
            duel("one", "Marie", "Rosa", 0)
            duel("two", "Rosa", "Davi", 0, [hard])
            duel("three", "Davi", "Ana", 0, [hard])
            duel("active", "Ana", "Marie", 0, ended=None)
            first = ranking()
            self.assertEqual([(row["name"], row["position"], row["points"], row["direct"]) for row in first],
                             [("Rosa", 1, 3, 3), ("Marie", 2, 3, 3), ("Davi", 3, 3, 0), ("Ana", 4, 0, 0)])
            self.assertTrue(first[1]["you"])
            self.assertEqual(first[1]["chemist"], "curie")
            self.assertEqual(ranking("?name=DAVI"), [first[2]])
            own = json.loads(self.request("GET", path + "?name=ROSA", Cookie=cookie)[2])["own"]
            self.assertEqual(own, first[1])
            self.assertEqual(ranking("?name=%25"), [])

            db.execute("DELETE FROM matches")
            comeback = [
                {"question": "1:0", "correct": [False, True], "damaged": 0, "damage": 25},
                {"question": "1:1", "correct": [True, False], "damaged": 1, "damage": 25},
            ]
            duel("one", "Marie", "Rosa", 0, comeback)
            duel("two", "Rosa", "Davi", 0)
            duel("three", "Davi", "Marie", 0)
            duel("draw", "Ana", "Rosa", None)
            # A draw changes Rosa's total, so remove it after checking the point value.
            self.assertEqual(ranking()[0]["points"], 4)
            db.execute("DELETE FROM matches WHERE id='draw'")
            self.assertEqual([(row["name"], row["position"], row["comebacks"]) for row in ranking()],
                             [("Marie", 1, 1), ("Davi", 2, 0), ("Rosa", 2, 0)])
            now = server.time.time()
            duel("week", "Davi", "Ana", 0, ended=now - 6 * 86400)
            duel("month", "Rosa", "Davi", None, ended=now - 29 * 86400)
            recent = ranking("?period=7")
            self.assertEqual([(row["name"], row["points"]) for row in recent], [("Davi", 3), ("Ana", 0)])
            month = ranking("?period=30")
            self.assertEqual([(row["name"], row["points"]) for row in month],
                             [("Davi", 4), ("Rosa", 1), ("Ana", 0)])
            self.assertEqual(len(ranking()), 4)
            for index in range(51):
                token = f"player-{index:02}"
                display = "Zélia" if index == 50 else f"Jogador {index:02}"
                db.execute("INSERT INTO players VALUES (?, ?, 'curie', 0, NULL)", (token, display))
                db.execute("INSERT INTO accounts VALUES (?, ?, ?, X'00', X'00', 0)",
                           (token, token, token + "@example.com"))
                db.execute("INSERT INTO matches VALUES (?, ?, ?, ?, 1)",
                           (token, players["Davi"], token, json.dumps({"winner": 0, "log": []})))
            capped = json.loads(self.request("GET", path, Cookie=cookie)[2])
            self.assertTrue(capped["hasMore"])
            self.assertFalse(any(row["name"] == "Zélia" for row in capped["entries"]))
            result = ranking("?name=ZELIA")
            self.assertEqual([(row["name"], row["position"]) for row in result], [("Zélia", 4)])


    def test_training_scores_on_server_and_persists_once_per_account(self):
        path = "/api/training"
        cookie = self.session("marie@example.com")
        other = self.session("other@example.com", "Rosa")
        self.assertEqual(self.request("GET", path)[0], 401)
        self.assertEqual(self.request("GET", "/training.json")[0], 404)
        self.assertEqual(self.request("GET", "/training.js")[0], 404)

        def progress(session):
            status, _, body = self.request("GET", path, Cookie=session)
            self.assertEqual(status, 200)
            return json.loads(body)["progress"]

        def post(action, data, session=cookie, expected=200):
            status, _, body = self.post(path + action, data, Cookie=session)
            self.assertEqual(status, expected)
            return json.loads(body)

        post("/start", {"topic": "Ácidos e bases", "difficulty": True}, expected=400)
        attempt = post("/start", {"topic": "Ácidos e bases", "difficulty": 0})
        self.assertEqual(attempt["total"], 2)
        self.assertEqual(set(attempt["question"]), {"index", "prompt", "options"})
        payload = {"id": attempt["id"], "index": 0, "choice": 0}
        post("/answer", payload, other, expected=404)
        post("/answer", dict(payload, index=1), expected=409)
        post("/answer", dict(payload, choice=4), expected=400)
        first = post("/answer", payload)
        self.assertEqual(first, post("/answer", payload))
        post("/answer", dict(payload, choice=1), expected=409)
        self.assertEqual(progress(cookie), {"attempts": 0, "hits": 0, "questions": 0})

        _, headers, _ = self.post("/api/auth/login", {"email": "marie@example.com", "password": self.password})
        second = headers["Set-Cookie"].split(";")[0]
        self.app.game = server.Game(self.app.game.path)
        active = json.loads(self.request("GET", path, Cookie=second)[2])["active"]
        self.assertEqual(active["id"], attempt["id"])
        self.assertEqual(active["question"], first["next"])
        self.assertIsNone(json.loads(self.request("GET", path, Cookie=other)[2])["active"])

        payload = dict(payload, index=1, choice=1, score=100)
        final = post("/answer", payload, second)
        hits = int(first["correct"] == 0) + int(final["correct"] == 1)
        self.assertEqual(final["score"], hits)
        self.assertIsNone(final["next"])
        self.assertEqual(final, post("/answer", payload))
        self.assertIsNone(json.loads(self.request("GET", path, Cookie=second)[2])["active"])
        self.assertEqual(progress(second), {"attempts": 1, "hits": hits, "questions": 2})
        self.assertEqual(progress(other), {"attempts": 0, "hits": 0, "questions": 0})
        dashboard = "/api/dashboard"
        self.assertEqual(self.request("GET", dashboard)[0], 401)
        for session in (second, other):
            status, _, body = self.request("GET", dashboard, Cookie=session)
            self.assertEqual(status, 200)
            self.assertEqual(json.loads(body)["training"], progress(session))

    def test_exam_delays_feedback_and_saves_private_review(self):
        base = "/api/training"
        cookie = self.session("marie@example.com")
        other = self.session("other@example.com", "Rosa")

        def post(action, payload):
            status, _, body = self.post(base + action, payload, Cookie=cookie)
            self.assertEqual(status, 200)
            return json.loads(body)

        attempt = post("/start", {"mode": "exam", "difficulty": 2})
        self.assertEqual(attempt["total"], 5)
        result_path = base + "/results/" + attempt["id"]
        self.assertEqual(self.request("GET", result_path, Cookie=cookie)[0], 404)
        question = attempt["question"]
        seen = set()
        for index in range(attempt["total"]):
            self.assertEqual(question["index"], index)
            seen.add(question["prompt"])
            answer = post("/answer", {"id": attempt["id"], "index": index, "choice": 0})
            question = answer["next"]
            if question:
                self.assertEqual(set(answer), {"next"})
        self.assertEqual(len(seen), 5)
        self.assertEqual(len(answer["mistakes"]), 5 - answer["score"])
        self.assertIsNone(answer["next"])
        self.assertEqual(self.request("GET", result_path, Cookie=other)[0], 404)
        self.assertEqual(self.request("GET", result_path)[0], 401)
        self.app.game = server.Game(self.app.game.path)
        status, _, body = self.request("GET", result_path, Cookie=cookie)
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {key: answer[key] for key in ("score", "total", "mistakes")})
        overview = json.loads(self.request("GET", base, Cookie=cookie)[2])
        self.assertEqual(overview["recent"][0]["id"], attempt["id"])
        self.assertEqual(overview["recent"][0]["difficulty"], 2)
        self.assertEqual(json.loads(self.request("GET", base, Cookie=other)[2])["recent"], [])

    def test_review_replays_only_mistakes_from_owned_completed_attempt(self):
        base = "/api/training"
        cookie = self.session("marie@example.com")
        other = self.session("other@example.com", "Rosa")

        def post(action, payload, session=cookie, expected=200):
            status, _, body = self.post(base + action, payload, Cookie=session)
            self.assertEqual(status, expected)
            return json.loads(body)

        original = post("/start", {"topic": "Ácidos e bases", "difficulty": 0})
        payload = {"mode": "review", "source": original["id"]}
        post("/start", payload, expected=404)
        question = original["question"]
        missed = question["prompt"]
        correct = {"Qual íon está associado a uma solução aquosa ácida?": "H₃O⁺",
                   "Uma solução tem pH 10 a 25 °C. Como ela é classificada?": "Básica"}
        choice = next(index for index, text in enumerate(question["options"]) if text != correct[missed])
        first = post("/answer", {"id": original["id"], "index": 0, "choice": choice})
        question = first["next"]
        choice = question["options"].index(correct[question["prompt"]])
        original_result = post("/answer", {"id": original["id"], "index": 1, "choice": choice})
        self.assertEqual(original_result["score"], 1)

        post("/start", payload, other, expected=404)
        post("/start", {"mode": "review", "source": []}, expected=400)
        review = post("/start", payload)
        self.assertEqual(review["total"], 1)
        question = review["question"]
        self.assertEqual(question["prompt"], missed)
        choice = question["options"].index(correct[missed])
        result = post("/answer", {"id": review["id"], "index": 0, "choice": choice})
        self.assertEqual((result["score"], result["mistakes"]), (1, []))
        post("/start", dict(payload, source=review["id"]), expected=400)
        overview = json.loads(self.request("GET", base, Cookie=cookie)[2])
        self.assertEqual(overview["progress"], {"attempts": 2, "hits": 2, "questions": 3})
        self.assertEqual(overview["recent"][0]["topic"], "Revisão de erros")
        saved = json.loads(self.request("GET", base + "/results/" + original["id"], Cookie=cookie)[2])
        self.assertEqual(saved["mistakes"], original_result["mistakes"])

    def test_training_history_paginates_filters_and_isolates_attempts(self):
        path = "/api/training/history"
        cookie = self.session("marie@example.com")
        other = self.session("other@example.com", "Rosa")
        self.assertEqual(self.request("GET", path)[0], 401)
        for query in ("page=0", "page=" + "9" * 30, "mode=invalid"):
            self.assertEqual(self.request("GET", f"{path}?{query}", Cookie=cookie)[0], 400)
        with closing(self.app.game.connect()) as db:
            accounts = {row["email"]: row["id"] for row in db.execute("SELECT email, id FROM accounts")}
            topics = ("Ácidos e bases", "", "Revisão de erros")
            for index in range(12):
                db.execute("""
                    INSERT INTO training_attempts (id, account, topic, difficulty, questions, answers, total, finished)
                    VALUES (?, ?, ?, 0, '[]', '[]', 1, ?)
                """, (str(index), accounts["marie@example.com"], topics[index % 3], index))
            db.execute("""
                INSERT INTO training_attempts (id, account, topic, difficulty, questions, answers, total)
                VALUES ('active', ?, '', 0, '[]', '[]', 1)
            """, (accounts["marie@example.com"],))

        def history(query="", session=cookie):
            status, _, body = self.request("GET", path + query, Cookie=session)
            self.assertEqual(status, 200)
            return json.loads(body)

        first = history()
        second = history("?page=2")
        self.assertTrue(first["hasNext"])
        self.assertFalse(second["hasNext"])
        self.assertEqual([row["id"] for row in first["items"] + second["items"]],
                         [str(index) for index in reversed(range(12))])
        for index, mode in enumerate(("practice", "exam", "review")):
            self.assertEqual([row["id"] for row in history("?mode=" + mode)["items"]],
                             [str(value) for value in reversed(range(index, 12, 3))])
        self.assertEqual(history(session=other), {"items": [], "hasNext": False})

    def test_study_lessons_are_public_and_completion_is_private(self):
        path = "/api/study"
        topic = "Ácidos e bases"
        cookie = self.session("marie@example.com")
        other = self.session("other@example.com", "Rosa")

        def study(**headers):
            status, _, body = self.request("GET", path, **headers)
            self.assertEqual(status, 200)
            return json.loads(body)

        guest = study()
        self.assertIn(topic, guest["lessons"])
        self.assertIn(topic, guest["practiceTopics"])
        self.assertEqual(guest["completed"], [])
        payload = {"topic": topic, "completed": True}
        self.assertEqual(self.post(path, payload)[0], 401)
        self.assertEqual(self.post(path, dict(payload, topic="Inválido"), Cookie=cookie)[0], 400)
        self.assertEqual(self.post(path, dict(payload, completed=1), Cookie=cookie)[0], 400)
        self.assertEqual(self.post(path, payload, Cookie=cookie, Origin="https://outro.example.com")[0], 403)
        for _ in range(2):
            self.assertEqual(self.post(path, payload, Cookie=cookie)[0], 200)

        _, headers, _ = self.post("/api/auth/login", {"email": "marie@example.com", "password": self.password})
        second = headers["Set-Cookie"].split(";")[0]
        self.app.game = server.Game(self.app.game.path)
        self.assertEqual(study(Cookie=second)["completed"], [topic])
        for session, count in ((second, 1), (other, 0)):
            status, _, body = self.request("GET", "/api/dashboard", Cookie=session)
            self.assertEqual(status, 200)
            self.assertEqual(json.loads(body)["study"], {"completed": count, "total": len(guest["lessons"])})
        self.assertEqual(study(Cookie=other), guest)
        self.assertEqual(study(), guest)
        for _ in range(2):
            self.assertEqual(self.post(path, dict(payload, completed=False), Cookie=second)[0], 200)
        self.assertEqual(study(Cookie=cookie)["completed"], [])

    def test_smtp_recovery_builds_link_from_configured_https_origin(self):
        config = {"REACAO_SMTP_HOST": "smtp.example.com", "REACAO_SMTP_FROM": "arena@example.com",
                  "REACAO_SMTP_PORT": "465", "REACAO_SMTP_USER": "arena", "REACAO_SMTP_PASSWORD": "test-secret"}
        with patch.dict("os.environ", config), patch("server.smtplib.SMTP_SSL") as smtp:
            self.assertIsNone(server.smtp_sender("http://localhost:8000"))
            send = server.smtp_sender("https://arena.example.com")
            send("marie@example.com", "fake-token")
        connection = smtp.return_value.__enter__.return_value
        message = connection.send_message.call_args.args[0]
        self.assertEqual(message["To"], "marie@example.com")
        self.assertIn("https://arena.example.com/#redefinir=fake-token", message.get_content())
        connection.login.assert_called_once_with("arena", "test-secret")

    def test_password_recovery_uses_single_use_links_and_revokes_sessions(self):
        email = "marie@example.com"
        cookie = self.session(email)
        _, headers, _ = self.post("/api/auth/login", {"email": email, "password": self.password})
        second = headers["Set-Cookie"].split(";")[0]
        forgot = "/api/auth/forgot"
        reset = "/api/auth/reset"
        self.assertEqual(self.post(forgot, {"email": email})[0], 503)
        sent = Queue()
        self.app.send_reset = lambda recipient, token: sent.put((recipient, token))
        status, _, unknown = self.post(forgot, {"email": "unknown@example.com"})
        self.assertEqual(status, 200)
        status, _, known = self.post(forgot, {"email": email})
        self.assertEqual((status, known), (200, unknown))
        recipient, token = sent.get(timeout=2)
        self.assertEqual(recipient, email)
        new_password = "nova-senha-para-teste"
        data = {"token": token, "password": new_password, "confirmation": new_password}
        self.assertEqual(self.post(reset, dict(data, confirmation="outra"))[0], 400)
        self.assertEqual(self.post(reset, data, Origin="https://outro.example.com")[0], 403)
        with patch("server.time.time", return_value=server.time.time() + 1801):
            self.assertEqual(self.post(reset, data)[0], 400)
        self.assertEqual(self.post(reset, data)[0], 200)
        self.assertEqual(self.post(reset, data)[0], 400)
        for session in (cookie, second):
            state = json.loads(self.request("GET", "/api/state", Cookie=session)[2])
            self.assertFalse(state["authenticated"])
        self.assertEqual(self.post("/api/auth/login", {"email": email, "password": self.password})[0], 401)
        self.assertEqual(self.post("/api/auth/login", {"email": email, "password": new_password})[0], 200)

    def test_password_confirmation_and_session_expiry(self):
        invalid = {"name": "Marie", "email": "marie@example.com", "password": self.password, "confirmation": "different"}
        status, _, body = self.post("/api/auth/register", invalid)
        self.assertEqual(status, 400)
        self.assertEqual(set(json.loads(body)["fieldErrors"]), {"confirmation"})
        status, _, body = self.post("/api/auth/register", {})
        self.assertEqual(status, 400)
        self.assertEqual(set(json.loads(body)["fieldErrors"]), {"name", "email", "password", "confirmation"})
        with patch("server.time.time", return_value=100):
            cookie = self.session("marie@example.com")
        with patch("server.time.time", return_value=100 + server.SESSION_SECONDS):
            _, _, body = self.request("GET", "/api/state", Cookie=cookie)
            self.assertFalse(json.loads(body)["authenticated"])

    def test_legacy_can_be_claimed_once_without_rewriting_participants(self):
        legacy = "legacy-player"
        with self.app.game.connect() as db:
            db.execute("INSERT INTO players VALUES (?, 'Antiga', 'curie', 0, NULL)", (legacy,))
            db.execute("INSERT INTO players VALUES ('other', 'Outra', 'curie', 0, NULL)")
            match = {"players": [{"name": "Antiga", "chemist": "curie"}, {"name": "Outra", "chemist": "curie"}],
                     "winner": 0, "reason": "score", "log": [], "ended": 100}
            db.execute("INSERT INTO matches VALUES ('legacy-match', ?, 'other', ?, 100)", (legacy, json.dumps(match)))
        cookie = "reacao=" + legacy
        _, _, body = self.request("GET", "/api/state", Cookie=cookie)
        self.assertTrue(json.loads(body)["legacyAvailable"])
        self.assertEqual(self.request("GET", "/api/history/legacy-match", Cookie=cookie)[0], 404)
        data = {"name": "Marie", "email": "legacy@example.com", "password": self.password,
                "confirmation": self.password, "claimLegacy": True}
        status, headers, _ = self.post("/api/auth/register", data, Cookie=cookie)
        self.assertEqual(status, 200)
        session = headers["Set-Cookie"].split(";")[0]
        self.assertEqual(self.request("GET", "/api/history/legacy-match", Cookie=session)[0], 200)
        self.assertEqual(self.request("GET", "/api/history/legacy-match", Cookie=cookie)[0], 404)
        self.assertEqual(self.post("/api/auth/register", dict(data, email="other@example.com"), Cookie=cookie)[0], 400)

    def test_local_origin_and_session_flags(self):
        status, headers, _ = self.register("local@example.com")
        self.assertEqual(status, 200)
        issued = headers["Set-Cookie"]
        self.assertIn("HttpOnly", issued)
        self.assertIn("SameSite=Lax", issued)
        self.assertNotIn("Secure", issued)
        host, port = self.app.server_address
        status, _, body = self.post("/api/ready", {"name": "Marie", "chemist": "curie"},
                                    Origin=f"http://{host}:{port}", Cookie=issued.split(";")[0])
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(body)["ready"])

    def test_public_origin_rejects_cross_site_writes_and_issues_secure_cookie(self):
        self.app.origin = server.public_origin("https://Arena.Example:443/")
        _, headers, _ = self.register("secure@example.com")
        issued = headers["Set-Cookie"]
        self.assertIn("; Secure", issued)
        cookie = issued.split(";")[0]
        data = {"name": "Marie", "chemist": "curie"}
        self.assertEqual(self.post("/api/ready", data, Origin="http://arena.example", Cookie=cookie)[0], 403)
        self.assertEqual(self.post("/api/ready", data, Origin="https://other.example", Cookie=cookie)[0], 403)
        self.assertEqual(self.post("/api/ready", data, Cookie=cookie, **{"Sec-Fetch-Site": "cross-site"})[0], 403)
        status, _, body = self.request("GET", "/api/state", Cookie=cookie)
        self.assertEqual(status, 200)
        self.assertFalse(json.loads(body)["ready"])
        self.assertEqual(self.post("/api/ready", data, Origin="https://arena.example", Cookie=cookie)[0], 200)

    def test_malformed_json_and_content_type_are_rejected(self):
        for body in ('{"name":', '[]', '[' * 1500 + ']' * 1500, " " * 4097):
            with self.subTest(length=len(body)):
                self.assertEqual(self.request("POST", "/api/ready", body,
                                             **{"Content-Type": "application/json"})[0], 400)
        self.assertEqual(self.request("POST", "/api/ready", "{}", **{"Content-Type": "text/plain"})[0], 400)

    def test_private_routes_and_duel_bank(self):
        self.assertEqual(self.request("GET", "/api/profile")[0], 404)
        self.assertEqual(self.request("GET", "/api/history/missing")[0], 404)
        self.assertEqual(self.request("GET", "/questions.json")[0], 404)
        self.assertEqual(self.request("GET", "/study.js")[0], 200)
        first = self.session("first@example.com", "Marie")
        second = self.session("second@example.com", "Dmitri")
        guest = self.session("guest@example.com", "Visitante")
        profile = self.request("GET", "/api/profile", Cookie=guest)
        self.assertEqual(profile[0], 200)
        self.assertNotIn("token", json.loads(profile[2]))
        for cookie, name, chemist in ((first, "Marie", "curie"), (second, "Dmitri", "mendeleev")):
            status, _, body = self.post("/api/ready", {"name": name, "chemist": chemist}, Cookie=cookie)
            self.assertEqual(status, 200)
        match = json.loads(body)["match"]
        route = "/api/history/" + match["id"]
        self.assertEqual(self.request("GET", route, Cookie=first)[0], 404)
        with patch("server.time.time", return_value=match["deadline"]):
            self.assertEqual(self.post("/api/leave", {"id": match["id"]}, Cookie=second)[0], 200)
        self.assertEqual(self.request("GET", route, Cookie=guest)[0], 404)
        self.assertEqual(self.request("GET", route, Cookie=first)[0], 200)
