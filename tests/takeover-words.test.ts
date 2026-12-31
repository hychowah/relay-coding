import assert from "node:assert/strict";
import { test } from "node:test";
import { OFFERS, STEPS, startsOne } from "../src/orchestrator.ts";

const { canStart, labelOf, saysOf, titleOf } = await import(new URL("../src/view/takeover-words.js", import.meta.url).href);

test("each place a handover can stand in has its own words, and none says more than is known", () => {
  const from = "claude:old", session = "claude:new", says = (step: string, fields: object = {}) => saysOf({ step, from, ...fields });
  for (const step of STEPS) assert.match(says(step, { holder: from }), /^[A-Z].*\.$/, step);
  for (const [text, expected] of [
    [says("asked", { unknown: true }), /cannot say who has the role/],
    [says("waiting", { problem: "x" }), /has not asked/],
    [says("waiting", { oldBusy: "asking" }), /your answer first/],
    [says("waiting", { oldBusy: "working" }), /finishes its turn first/],
    [says("waiting", { oldBusy: "working", late: true }), /or you start fresh/],
    [says("waiting", { oldBusy: "unknown" }), /cannot read what the session does now, so it waits\.$/],
    [says("waiting", { oldBusy: "unknown", late: true }), /You can also start fresh/],
    [says("waiting", { paused: "mode" }), /asks you before it hands over/],
    [says("ready", { paused: "off" }), /Automatic handover is off, and nobody has the role now/],
    [says("ready", { paused: "mode" }), /skips approvals, and nobody has the role now/],
    // A refused Start fresh: the old session never gave it up.
    [says("ready", { paused: "off", holder: from, problem: "x" }), /^The new session did not start\.$/],
    [says("claiming", { problem: "x" }), /could not confirm that a new session started, so it will not start another/],
    [says("claiming", { session, problem: "x" }), /could not confirm that the reminder reached the new session/],
    [says("claiming", { session, late: true }), /after 5 minutes/],
    [says("stopping", { session, holder: session, paused: "off" }), /Automatic handover is off, so the old one still runs/],
    [says("stopping", { session, holder: session, problem: "x" }), /did not stop/],
    [says("stopping", { session }), /^Nobody has the role now/],
    [says("keeping", { problem: "x" }), /could not confirm that the session knows/],
    [says("keeping", { holder: from }), /told the session to keep/],
    [says("keeping", { late: true }), /has not taken the role back/],
    [says("ended", { holder: from }), /The old session has the role again/],
    [says("ended", { holder: "claude:other" }), /Another session took the role.*The old session still runs/],
    [saysOf({ step: "ended", session, holder: "claude:other" }), /took the role first\. The one this app started still runs/],
  ] as const) assert.match(text, expected);
});

test("a button says what it does, and one that starts a session names a mode that skips approvals", () => {
  const label = (offer: string, step: string) => labelOf(offer, { step }, " in Yolo");
  for (const offer of OFFERS) assert.ok(labelOf(offer, { step: "asked" }, ""), offer);
  for (const [offer, step] of [["continue", "waiting"], ["fresh", "waiting"], ["fresh", "asked"], ["retry", "ready"]]) assert.match(label(offer, step), / in Yolo$/);
  for (const [offer, step] of [["retry", "asked"], ["cancel", "waiting"], ["stop", "stopping"], ["give-back", "ready"]]) assert.doesNotMatch(label(offer, step), /Yolo/);
  for (const offer of OFFERS) for (const step of STEPS) assert.equal(canStart(offer, { step }), startsOne(offer, { step }), `${offer} at ${step}, as the server has it`);
  assert.deepEqual(["stopping", "ended", "ready", "claiming"].map((step) => label("leave", step)), ["Leave it running", "Leave it running", "End the handover", "Stop waiting"]);
});

test("the heading says whether a takeover needs the user, goes on or is off", () => {
  assert.deepEqual([{ from: "claude:a", step: "asked", needsUser: true }, { step: "claiming", needsUser: true }, { from: "claude:a", step: "asked", needsUser: false },
    { step: "claiming", needsUser: false }, { from: "claude:a", step: "keeping", needsUser: false }].map(titleOf),
  ["Handover needs you", "New orchestrator needs you", "Handover under way", "New orchestrator under way", "Handover off"]);
});
