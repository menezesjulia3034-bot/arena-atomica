"""Duels leaderboard derived from completed matches."""

import json
from collections import Counter, defaultdict

from accounts import search_name


COMEBACK_THRESHOLD = 25


def duel_points(winner, side):
    return 1 if winner is None else 3 if winner == side else 0


def comeback(rounds, winner):
    if winner is None:
        return False
    damage_taken = [0, 0]
    for entry in rounds:
        damaged, damage = entry.get("damaged"), entry.get("damage")
        if not isinstance(damage, int) or (damaged is not None and damaged not in (0, 1)):
            # Historical rounds without damage data cannot establish a life deficit.
            return False
        if damaged is not None:
            damage_taken[damaged] += damage
        if damage_taken[winner] - damage_taken[1 - winner] >= COMEBACK_THRESHOLD:
            return True
    return False


def leaderboard(db, viewer, hard_level, since=None, query_name=""):
    matches = db.execute("""
        SELECT m.first, m.second, m.data, first_player.name AS first_name, second_player.name AS second_name,
               first_player.chemist AS first_chemist, second_player.chemist AS second_chemist
        FROM matches AS m
        JOIN accounts AS first_account ON first_account.player=m.first
        JOIN accounts AS second_account ON second_account.player=m.second
        JOIN players AS first_player ON first_player.token=m.first
        JOIN players AS second_player ON second_player.token=m.second
        WHERE m.ended IS NOT NULL AND (? IS NULL OR m.ended>=?)
    """, (since, since))
    hard_prefix = f"{hard_level}:"
    players = {}
    confrontations = defaultdict(Counter)
    for row in matches:
        match = json.loads(row["data"])
        winner, rounds = match["winner"], match["log"]
        came_back = comeback(rounds, winner)
        for side, (token, other, name, chemist) in enumerate((
            (row["first"], row["second"], row["first_name"], row["first_chemist"]),
            (row["second"], row["first"], row["second_name"], row["second_chemist"]),
        )):
            player = players.setdefault(token, {"name": name, "chemist": chemist, "points": 0, "wins": 0, "draws": 0,
                                                "losses": 0, "direct": 0, "hardHits": 0, "comebacks": 0})
            points = duel_points(winner, side)
            confrontations[token][other] += points
            player["points"] += points
            outcome = "draws" if winner is None else "wins" if winner == side else "losses"
            player[outcome] += 1
            player["hardHits"] += sum(entry["correct"][side] for entry in rounds
                                      if entry["question"].startswith(hard_prefix))
            player["comebacks"] += int(winner == side and came_back)

    for token, opponents in confrontations.items():
        player = players[token]
        player["direct"] = sum(points for other, points in opponents.items()
                               if players[other]["points"] == player["points"])

    def score(player):
        return tuple(player[key] for key in ("points", "direct", "hardHits", "comebacks"))

    ordered = sorted(players.items(), key=lambda item: (
        tuple(-value for value in score(item[1])), item[1]["name"].casefold(), item[0]
    ))
    needle = search_name(query_name)
    entries, own, has_more = [], None, False
    last_score = None
    for index, (token, player) in enumerate(ordered, 1):
        current_score = score(player)
        if current_score != last_score:
            position = index
            last_score = current_score
        result = {**player, "position": position, "you": token == viewer}
        matches_name = not needle or needle in search_name(player["name"])
        if matches_name and len(entries) < 50:
            entries.append(result)
        else:
            has_more |= matches_name
            if result["you"]:
                own = result
    return {"entries": entries, "own": own, "hasMore": has_more}
