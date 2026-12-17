// Run with node --test tests/falling-expression.cjs
const { test } = require("node:test");
const assert = require("node:assert/strict");
global.window = {};
require("../lib/falling-core.jsx");
require("../lib/falling-midi-songs.jsx");
const { shapePlayback, parseMidi } = window.FallingCore;

test("pedal follows MIDI channels across tracks and lifts before a repeated key", () => {
  const track = bytes => [77, 84, 114, 107, 0, 0, 0, bytes.length + 4, ...bytes, 0, 255, 47, 0];
  const file = Uint8Array.from([
    77, 84, 104, 100, 0, 0, 0, 6, 0, 1, 0, 2, 0, 24,
    ...track([0, 176, 64, 127, 72, 176, 64, 0]),
    ...track([0, 144, 60, 36, 0, 145, 64, 70, 12, 129, 64, 0,
      0, 128, 60, 0, 12, 144, 60, 96, 12, 144, 60, 0]),
  ]);
  const { events } = parseMidi(file);
  assert.deepEqual(events.map(n => n.strike), [36, 70, 96]);
  assert.deepEqual(events.map(n => n.ring), [3, 0, 2]);
  shapePlayback(events, 4, "normal");
  assert.ok(events[0].soundBeats < 1);
  assert.equal(events[1].soundBeats, 0.5);
  assert.equal(events[2].soundBeats, 2);
  assert.ok(events[2].velocity > events[0].velocity);
});

test("a plain score gets articulation and a stronger melody without changing practice targets", () => {
  const score = [
    { midi: 48, start: 0, dur: 2, hand: "L" },
    { midi: 64, start: 0, dur: 1, hand: "R" },
    { midi: 67, start: 1, dur: 1, hand: "R" },
  ];
  const notes = score.map(n => ({ ...n }));
  shapePlayback(notes, 4, "lyrical");
  assert.ok(notes[0].velocity < notes[1].velocity);
  assert.ok(notes[1].soundBeats > 1);
  assert.deepEqual(notes.map(({ velocity, soundBeats, ...n }) => n), score);
  shapePlayback(notes, 4, "crisp");
  assert.ok(notes[1].soundBeats < 1);
});

test("all packed arrangements have complete and playable dynamics", () => {
  for (const { m, name } of Object.values(window.FALLING_SONGS_MIDI)) {
    if (m.v) {
      assert.equal(m.v.length, m.e.length, name);
      assert.ok(m.v.every(v => Number.isInteger(v) && v > 0 && v <= 127), name);
    }
    if (m.take) {
      assert.equal(m.take.e.length, m.e.length, name);
      assert.ok(m.take.e.every(([, , seconds, gain]) => seconds > 0 && gain > 0 && gain <= 1), name);
      continue;
    }
    const notes = m.e.map(([midi, start, dur, hand, ring], i) =>
      ({ midi, start, dur, hand: hand ? "L" : "R", ring, strike: m.v?.[i] }));
    shapePlayback(notes, m.b, "normal");
    assert.ok(new Set(notes.map(n => n.velocity)).size > 1, name);
    const last = new Map();
    for (const n of notes) {
      assert.ok(n.velocity > 0 && n.velocity <= 1 && n.soundBeats > 0, name);
      const prev = last.get(n.midi);
      if (prev && prev.start !== n.start) assert.ok(prev.start + prev.soundBeats <= n.start, name);
      last.set(n.midi, n);
    }
  }
});
