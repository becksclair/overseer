import { expect, test } from "bun:test";
import { keyWords, matchQuestion } from "./question-match.ts";

test.each([
  ["Where did I put the pasta?", "Uh, by the way, I can't remember, where did I put the pasta?"],
  ["Where did I put the pasta?", "Did you see where the pasta went?"],
  ["Where did I put the pasta?", "Kate, any idea where that pasta's got to?"],
  ["How many eggs are on the counter?", "Could you tell me the number of eggs on the counter?"],
  ["Where is the red mug now?", "Um, where's the red mug right now?"],
  ["Did I turn the tap off?", "Have I turned the tap off?"],
  [
    "Where was the knife before I moved it?",
    "Where did I have the knife earlier, before moving it?",
  ],
  ["What did I do after I opened the fridge?", "After opening the fridge, what did I do?"],
])("%s is asked by %s", (question, heard) => {
  expect(matchQuestion(question, heard)).toBe("full");
});

test.each([
  // A word that picks the object or the moment is missing.
  ["Where is the red mug now?", "Where's the mug?"],
  ["Where was the knife before I moved it?", "Where is the knife?"],
  // Another interrogative.
  ["How many eggs are on the counter?", "Are there eggs on the counter?"],
  // The object is not named.
  ["Where did I put the pasta?", "Where did it go?"],
])("%s may or may not be asked by %s", (question, heard) => {
  expect(matchQuestion(question, heard)).toBe("partial");
});

test.each([
  ["Where did I put the pasta?", "This pasta smells amazing."],
  ["Where did I put the pasta?", "How was your day?"],
  ["Where did I put the pasta?", "Where are you from?"],
])("%s is not asked by %s", (question, heard) => {
  expect(matchQuestion(question, heard)).toBe("none");
});

test("keeps the words that carry the question", () => {
  expect(keyWords("Where was the red knife before I moved it?")).toEqual([
    "red",
    "knif",
    "befor",
    "mov",
  ]);
});
