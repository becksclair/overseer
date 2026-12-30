/**
 * Two days of a chat, with the messages, jobs, updates and gaps of a real one and the sizes of what
 * was in them. The words are invented.
 */
import {
  type chatRehearsal,
  type Definitions,
  filler,
  HOUR,
  MINUTE,
  type Step,
} from "./chat-rehearsal.ts";

const at = (version: string, sizes: Record<string, number>): Definitions =>
  Object.fromEntries(Object.entries(sizes).map(([name, size]) => [name, { size, version }]));

const FIRST = at("First", {
  list_reminders: 803,
  list_rules: 1067,
  add_rule: 1088,
  update_rule: 1353,
  delete_rule: 1173,
  ask_to_buy: 3019,
  save_reminder: 2668,
  change_reminder: 2426,
  delete_reminder: 1570,
  add_to_other_work: 1194,
  stop_other_work: 1020,
  web_search: 1376,
  web_fetch: 1908,
  show_files: 1560,
  recall: 1784,
  list_plugins: 1276,
  spawn_agent: 14_361,
  send_input: 9_315,
  wait_agent: 1377,
  list_agents: 883,
  read_agent: 1035,
  close_agent: 1285,
  peek_context: 1422,
  search_pointers: 1325,
  tool_search: 1564,
});
const SECOND: Definitions = {
  ...FIRST,
  ...at("Second", {
    objectives: 27_748,
    save_reminder: 2927,
    add_to_other_work: 1193,
    recall: 2175,
    spawn_agent: 14_902,
    send_input: 9_625,
    close_agent: 1399,
    js: 1243,
    js_reset: 838,
    js_add: 946,
    search_pointers: 1337,
    tool_search: 1835,
  }),
};
const READS = at("Second", {
  read_app: 1137,
  list_reads: 918,
  read_texts: 2813,
  find_notes: 907,
  read_contacts: 1447,
});
const THIRD: Definitions = {
  ...SECOND,
  ...at("Third", { nearby_places: 1219, show_files: 1630, look_at_phone: 1032, tool_search: 1972 }),
};
const FOURTH: Definitions = { ...THIRD, ...at("Fourth", { tool_search: 2006 }) };
const { stop_other_work: _, add_to_other_work: __, ...LASTING } = FOURTH;
const FIFTH: Definitions = {
  ...LASTING,
  ...at("Fifth", {
    change_request: 1300,
    stop_request: 1138,
    show_files: 1718,
    recall: 2415,
    use_computer: 1528,
    spawn_agent: 14_966,
    tool_search: 2056,
  }),
};
const SIXTH: Definitions = { ...FIFTH, ...at("Sixth", { spawn_agent: 14_927, send_input: 9_724 }) };
/** Every definition is shorter, as after #1020. */
export const NEWEST = at("Newest", {
  list_reminders: 570,
  list_rules: 834,
  add_rule: 841,
  update_rule: 900,
  delete_rule: 734,
  objectives: 13_844,
  ask_to_buy: 2524,
  save_reminder: 2282,
  change_reminder: 1630,
  delete_reminder: 1106,
  change_request: 1182,
  stop_request: 891,
  web_search: 1129,
  web_fetch: 1634,
  nearby_places: 972,
  show_files: 1389,
  look_at_phone: 785,
  recall: 1989,
  use_computer: 1281,
  list_plugins: 1010,
  spawn_agent: 13_382,
  send_input: 1744,
  wait_agent: 1130,
  list_agents: 621,
  read_agent: 756,
  close_agent: 1152,
  js: 982,
  js_reset: 605,
  js_add: 699,
  peek_context: 1221,
  search_pointers: 1090,
  tool_search: 1793,
});
export const PHONE = at("Newest", {
  save_to_phone: 1406,
  save_procedure: 1471,
  read_contacts: 1200,
  find_files: 2549,
  open_file: 1119,
});

type Chat = Awaited<ReturnType<typeof chatRehearsal>>;
const says = (chars: number, seed: string): Step => ({ says: filler(chars, seed) });
const step = (...calls: [name: string, asks: number, returns: number][]): Step => ({
  calls: calls.map(([name, asks, returns]) => ({ name, asks, returns })),
});

/** Up to the moment when the owner leaves in the evening of the second day. */
export async function twoDays(chat: Chat): Promise<void> {
  const update = async (definitions: Definitions) => {
    await chat.restart();
    chat.use(definitions);
  };
  chat.use(FIRST);
  await chat.say("Hey, are you there? The gate code is 4417.", says(295, "a"));
  await chat.away(MINUTE);
  await chat.say("Marta wants her notes signed with just a B.", says(563, "b"));
  await chat.away(MINUTE);
  await chat.say("They changed the gate, the code is 5802 now.", says(274, "c"));
  await chat.away(16 * HOUR);

  await update(SECOND);
  await chat.say(
    "What is new since yesterday?",
    { calls: [{ name: "tool_search", asks: 115, returns: 4_510, brings: READS }] },
    step(["read_app", 41, 1_447], ["read_texts", 64, 10_125]),
    step(["read_app", 78, 8_087], ["web_fetch", 213, 4_884]),
    says(519, "d"),
  );
  await chat.say("Nothing from the painter?", says(105, "e"));
  await chat.away(86 * MINUTE);

  await update(THIRD);
  await chat.say(
    `Plan the trip to the lighthouse. ${filler(220, "trip")}`,
    step(["recall", 192, 1_014], ["web_search", 164, 15_358]),
    step(["web_fetch", 153, 17_049], ["web_fetch", 180, 154], ["nearby_places", 721, 881]),
    step(["web_search", 239, 487]),
    step(["js", 643, 521]),
    step(["js", 1_520, 759]),
    step(["js", 519, 215]),
    step(["js", 4_114, 206]),
    step(["js", 202, 476]),
    step(["js", 1_274, 416]),
    step(["show_files", 116, 170]),
    says(1_051, "f"),
  );
  await chat.away(2 * MINUTE);
  await chat.say("Lovely, the early ferry then.", says(221, "g"));
  await chat.away(3 * MINUTE);
  await update(FOURTH);
  await chat.say(
    "Put it in my calendar, please.",
    step(["js", 806, 803]),
    step(["js", 435, 1_921]),
    says(233, "h"),
  );
  await chat.away(33 * MINUTE);
  await chat.say("Did the helper finish its report?", says(899, "i"));
  await chat.away(171 * MINUTE);

  await update(FIFTH);
  await chat.say("And how is the heron doing?", says(226, "j"));
  await chat.away(MINUTE);
  await update(SIXTH);
  await chat.say("The fern goes on the balcony.", says(429, "k"));
  await chat.away(7 * HOUR);

  await update(NEWEST);
  await chat.say(
    "Send the ferry tickets to my phone. The spare key is with Mira.",
    { calls: [{ name: "tool_search", asks: 76, returns: 429, brings: PHONE }] },
    step(["save_to_phone", 125, 398]),
    says(129, "l"),
  );
}
