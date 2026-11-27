import json
import secrets
import time
from contextlib import closing
from pathlib import Path


BANK = json.loads(Path(__file__).with_name("training.json").read_text(encoding="utf-8"))
RNG = secrets.SystemRandom()
SCHEMA = """
CREATE TABLE IF NOT EXISTS training_attempts (
    id TEXT PRIMARY KEY,
    account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    topic TEXT NOT NULL,
    difficulty INTEGER NOT NULL,
    questions TEXT NOT NULL,
    answers TEXT NOT NULL,
    total INTEGER NOT NULL,
    hits INTEGER NOT NULL DEFAULT 0,
    finished REAL
);
CREATE INDEX IF NOT EXISTS training_by_account ON training_attempts(account, finished);
"""


def public_question(questions, index):
    if index == len(questions):
        return None
    prompt, options, _, _ = questions[index]
    return {"index": index, "prompt": prompt, "options": options}


def completed_result(questions, answers, hits):
    mistakes = []
    for (prompt, options, correct, explanation), choice in zip(questions, answers):
        if choice != correct:
            mistakes.append({"prompt": prompt, "correct": options[correct],
                             "answer": options[choice], "explanation": explanation})
    return {"score": hits, "total": len(questions), "mistakes": mistakes}


class Training:
    def __init__(self, connect):
        self.connect = connect
        with closing(connect()) as db:
            db.executescript(SCHEMA)

    @staticmethod
    def totals(db, account):
        return dict(db.execute("""
            SELECT COUNT(*) AS attempts, COALESCE(SUM(hits), 0) AS hits,
                   COALESCE(SUM(total), 0) AS questions
            FROM training_attempts WHERE account=? AND finished IS NOT NULL
        """, (account,)).fetchone())

    def overview(self, account):
        with closing(self.connect()) as db:
            totals = self.totals(db, account)
            recent = db.execute("""
                SELECT id, topic, difficulty, hits, total, finished
                FROM training_attempts WHERE account=? AND finished IS NOT NULL
                ORDER BY finished DESC, id DESC LIMIT 10
            """, (account,)).fetchall()
        return {"topics": list(BANK), "progress": totals, "recent": [dict(row) for row in recent]}

    def result(self, account, attempt):
        with closing(self.connect()) as db:
            row = db.execute("""
                SELECT questions, answers, hits FROM training_attempts
                WHERE id=? AND account=? AND finished IS NOT NULL
            """, (attempt, account)).fetchone()
        if row is None:
            return 404, {"error": "Resultado de treino indisponível."}
        return 200, completed_result(json.loads(row["questions"]), json.loads(row["answers"]), row["hits"])

    def start(self, account, payload):
        mode = payload.get("mode", "practice")
        topic, difficulty = payload.get("topic"), payload.get("difficulty")
        if type(difficulty) is not int or not 0 <= difficulty < 3:
            return 400, {"error": "Escolha uma dificuldade válida."}
        if mode == "exam":
            topic = ""
            bank = [RNG.choice(levels[difficulty]) for levels in BANK.values()]
        elif mode == "practice" and isinstance(topic, str) and topic in BANK:
            bank = BANK[topic][difficulty]
        else:
            return 400, {"error": "Escolha um modo e um assunto válidos."}

        questions = []
        for prompt, correct, distractors, explanation in bank:
            options = [correct, *distractors]
            RNG.shuffle(options)
            questions.append((prompt, options, options.index(correct), explanation))
        RNG.shuffle(questions)
        attempt = secrets.token_urlsafe(18)
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("DELETE FROM training_attempts WHERE account=? AND finished IS NULL", (account,))
            db.execute("""
                INSERT INTO training_attempts (id, account, topic, difficulty, questions, answers, total)
                VALUES (?, ?, ?, ?, ?, '[]', ?)
            """, (attempt, account, topic, difficulty, json.dumps(questions), len(questions)))
        return 200, {"id": attempt, "total": len(questions), "question": public_question(questions, 0)}

    def answer(self, account, payload):
        attempt, index, choice = (payload.get(key) for key in ("id", "index", "choice"))
        if not isinstance(attempt, str) or type(index) is not int or type(choice) is not int:
            return 400, {"error": "Resposta inválida."}

        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM training_attempts WHERE id=? AND account=?",
                             (attempt, account)).fetchone()
            if row is None:
                return 404, {"error": "Este treino não está mais disponível. Comece outro treino."}
            questions, answers = json.loads(row["questions"]), json.loads(row["answers"])
            if not 0 <= index < len(questions) or not 0 <= choice < len(questions[index][1]):
                return 400, {"error": "Resposta inválida."}
            if index > len(answers) or (index < len(answers) and choice != answers[index]):
                return 409, {"error": "Esta resposta não corresponde à questão atual do treino."}

            hits = row["hits"]
            _, _, correct, explanation = questions[index]
            if index == len(answers):
                answers.append(choice)
                hits += int(choice == correct)
                finished = time.time() if len(answers) == len(questions) else None
                db.execute("UPDATE training_attempts SET answers=?, hits=?, finished=? WHERE id=?",
                           (json.dumps(answers), hits, finished, attempt))

        result = {"next": public_question(questions, index + 1)}
        if row["topic"]:
            result.update(correct=correct, explanation=explanation)
        if result["next"] is None:
            result.update(completed_result(questions, answers, hits))
        return 200, result
