import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).parents[1]
sys.path.insert(0, str(ROOT / "rag"))
from bench import QUESTIONS, PROMPTS, says, table  # noqa: E402
from strategies import BM25, Chunk, Strategies, fuse, json_list, judge, normal  # noqa: E402

C = [Chunk("a", "SEV1 outage: acknowledge within 5 minutes"), Chunk("b", "SEV2 degraded: acknowledge within 15 minutes"),
     Chunk("c", "Annual leave is 24 days"), Chunk("d", "Sick leave is 12 days")]


def make(ask, order=("c", "d", "a", "b")):
    seen = []

    def search(q, k):
        seen.append(q)
        return [next(c for c in C if c.id == i) for i in order][:k]

    return Strategies(search, ask, C), seen


def test_bm25_finds_the_exact_code():
    assert BM25(C).search("sev2 time", 1)[0].id == "b"
    assert BM25(C).search("nothing here", 3) == []


def test_fusion_rewards_agreement():
    assert [c.id for c in fuse([[C[0], C[1]], [C[2], C[1]]], 2)][0] == "b"


def test_hybrid_beats_vector_on_an_exact_term():
    s, _ = make(lambda p: "")
    assert "b" not in [c.id for c in s.vector("sev2")]
    assert "b" in [c.id for c in s.hybrid("sev2")]


def test_model_strategies_use_the_reply():
    s, seen = make(lambda p: 'Sure: ["paternity", "parental"]')
    s.multiquery("baby")
    assert seen == ["baby", "paternity", "parental"]
    s, seen = make(lambda p: '["one?", "two?"]')
    s.decompose("one and two?")
    assert seen == ["one?", "two?"]
    s, seen = make(lambda p: "Employees get 26 weeks.")
    s.hyde("baby")
    assert seen == ["Employees get 26 weeks."]


def test_bad_model_replies_fall_back():
    for reply in ("no list", "[99, -1, true]", '["x"]', "[1, 2"):
        s, _ = make(lambda p, r=reply: r)
        assert len(s.rerank("sev2")) == 3
    s, seen = make(lambda p: "sorry")
    s.decompose("q")
    assert seen == ["q"]
    assert json_list("[1, 2]") == [1, 2]


def test_rerank_order():
    s, _ = make(lambda p: "[2, 0]")
    pool = s.hybrid("leave", 10)
    assert [c.id for c in s.rerank("leave")][:2] == [pool[2].id, pool[0].id]


def test_judge_needs_every_fact():
    assert judge([C[2], C[3]], ["24 days", "12 days"]) == {"hit1": False, "hit3": True, "rr": 0.5}
    assert judge([C[2]], ["24 days", "12 days"])["rr"] == 0
    assert judge([Chunk("x", "**24 days**\nof leave")], ["24 days of leave"])["hit1"]


def test_every_fact_exists_in_the_documents():
    docs = normal(" ".join(p.read_text() for p in (ROOT.parent / "poc-02-rag" / "docs").rglob("*.md")))
    assert not [q["id"] for q in QUESTIONS for f in q["facts"] if normal(f) not in docs]
    assert len({q["id"] for q in QUESTIONS}) == len(QUESTIONS) == 18


def test_table():
    r = table({"vector": [{"id": "a", "hit1": True, "hit3": True, "rr": 1, "calls": 0, "ms": 10}, {"id": "b", "hit1": False, "hit3": False, "rr": 0, "calls": 2, "ms": 30}]})[0]
    assert (r["hit@1"], r["mrr"], r["model calls"], r["ms"], r["missed"]) == (0.5, 0.5, 1.0, 20, "b")
    json.dumps(r)


def test_answers_are_graded():
    assert says("You get 24 days [1].", ["24"]) and not says("Not found. [1]", ["24"])
    assert says("No, it cannot be carried forward.", ["cannot|not be"]) and not says("₹4,000 per day", ["4,000", "monday"])
    assert all(q["say"] for q in QUESTIONS)
    assert all(p.format(sources="s", q="q") for p in PROMPTS.values())
    assert says("Quote: Not found in stores.\nAnswer: 24 days [1].", ["24"]) and not says("Quote: 24 days\nAnswer: Not found.", ["24"])
    assert says("Report it within one hour [2].", ["1 hour"])
