"""Choose a fresh handset question and verify the complete physical recording."""

import re
import secrets


def normalized(word: str) -> str:
    return re.sub(r"[^a-z]", "", word.lower())


CHALLENGES = [
    ("Which planet is famous for the Great Red Spot", "Jupiter"),
    ("Which reptile changes color to blend in", "chameleon"),
    ("What tool tells you the temperature", "thermometer"),
    ("Which animal builds dams in rivers", "beaver"),
    ("What gemstone is typically made from compressed carbon", "diamond"),
    ("Which gas makes up most of Earth’s atmosphere", "nitrogen"),
    ("Which instrument has a slide instead of valves", "trombone"),
    ("What is the largest living species of penguin", "emperor"),
    ("What substance in plants makes leaves look green", "chlorophyll"),
    ("What is the tallest living land animal", "giraffe"),
    ("What tree produces acorns", "oak"),
    ("Which animal has a pouch and hops on two feet in Australia", "kangaroo"),
    ("What food do silkworms eat, from what tree", "mulberry"),
    ("Which black and white bear primarily eats bamboo", "panda"),
    ("Which ocean is the largest on Earth", "Pacific"),
    ("Which Greek god carries a trident", "Poseidon"),
    ("What material does a potter put on the wheel", "clay"),
    ("What tool shows direction using a magnetic needle", "compass"),
    ("Which red spice is made from dried peppers", "paprika"),
    ("Which metal forms the filament in traditional light bulbs", "tungsten"),
    ("Which large desert lies across northern Africa", "Sahara"),
    ("Which giant mammal has a long trunk", "elephant"),
    ("What is the hardest part of a human tooth", "enamel"),
    ("Which flightless bird lays the largest egg", "ostrich"),
    ("What color do you get by mixing blue and yellow paint", "green"),
    ("What is the smallest prime number", "two"),
    ("Which mammal carries its young in a pouch and eats eucalyptus", "koala"),
    ("What is the SI unit of electrical resistance", "ohm"),
    ("Which continent contains the South Pole", "Antarctica"),
    ("Which insect makes a cocoon to produce silk", "silkworm"),
    ("Which animal gives its name to a pedestrian crossing with stripes", "zebra"),
    ("Which planet is closest to the sun", "Mercury"),
]


def choose(history: str, used: set[str]) -> tuple[str, str]:
    """Call only once greeting playback has completed and the room is quiet."""
    available = [
        (question, target)
        for question, target in CHALLENGES
        if target.lower() not in used
        and not re.search(
            r"\b" + re.escape(target) + r"\b", history, flags=re.IGNORECASE
        )
        and target.lower() not in question.lower()
    ]
    if not available:
        raise ValueError("No unseen handset challenge remains")
    question, target = secrets.choice(available)
    return question + "? One word, please.", target


def measure(
    words: list[dict], target: str, cue_start_ms: float, cue_end_ms: float
) -> dict:
    """Words are aligned across the entire call, including the greeting, on one clock."""
    names = [normalized(word["word"]) for word in words]
    end_index = next(
        (
            i + 2
            for i in range(len(words) - 2)
            if names[i : i + 3] == ["one", "word", "please"]
            and words[i]["startMs"] >= cue_start_ms - 100
            and words[i + 2]["endMs"] <= cue_end_ms + 500
        ),
        None,
    )
    if end_index is None:
        return {"valid": False, "reason": "recorded prompt ending missing"}
    target = normalized(target)
    boundary = words[end_index]["endMs"]
    if any(
        name == target and (i <= end_index or word["startMs"] < boundary)
        for i, (name, word) in enumerate(zip(names, words, strict=True))
    ):
        return {"valid": False, "reason": "target heard before question ended"}
    for name, word in zip(names[end_index + 1 :], words[end_index + 1 :], strict=True):
        if name == target:
            return {
                "valid": True,
                "endOfQuestionToAlignedReplyMs": round(word["startMs"] - boundary),
            }
    return {"valid": False, "reason": "target missing after question"}
