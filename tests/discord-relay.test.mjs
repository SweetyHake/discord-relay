import test from "node:test";
import assert from "node:assert/strict";

const settingsStore = new Map();
const hookDefs = new Map();
const emittedSocket = [];
const calledHooks = [];

function resetEnv() {
  settingsStore.clear();
  hookDefs.clear();
  emittedSocket.length = 0;
  calledHooks.length = 0;

  settingsStore.set("relayUserId", "relay1");
  settingsStore.set("discordUserProfiles", {});
  settingsStore.set("foundryDiscordIdsMap", {});
  settingsStore.set("discordVoiceChatUserIds", []);
  settingsStore.set("discordVoiceChatData", {});
  settingsStore.set("overlayPopup", "tab");

  globalThis.foundry = {
    utils: {
      deepClone: (v) => structuredClone(v),
      mergeObject: (a, b) => ({ ...a, ...b }),
      equals: (a, b) => JSON.stringify(a) === JSON.stringify(b),
    },
    applications: {
      api: {
        ApplicationV2: class {},
        HandlebarsApplicationMixin: (B) => class extends B {},
      },
      instances: new Map(),
    },
  };

  globalThis.Hooks = {
    once() {},
    on() {},
    off() {},
    callAll(name, ...args) {
      calledHooks.push({ name, args });
    },
  };

  const users = new Map([
    ["gm1", { id: "gm1", isGM: true, active: true }],
    ["relay1", { id: "relay1", isGM: false, active: true }],
    ["player2", { id: "player2", isGM: false, active: true }],
  ]);

  globalThis.game = {
    user: users.get("gm1"),
    users: {
      get: (id) => users.get(id) ?? null,
      filter: (fn) => [...users.values()].filter(fn),
    },
    i18n: {
      localize: (k) => k,
      format: (k) => k,
    },
    socket: {
      emit: (ch, msg) => emittedSocket.push({ ch, msg }),
      on: (ch, fn) => { globalThis.__socketHandler = fn; },
    },
    settings: {
      settings: new Map([
        ["discord-relay.relayUserId", { scope: "world" }],
        ["discord-relay.discordUserProfiles", { scope: "world" }],
        ["discord-relay.foundryDiscordIdsMap", { scope: "world" }],
        ["discord-relay.discordVoiceChatUserIds", { scope: "world" }],
        ["discord-relay.discordVoiceChatData", { scope: "world" }],
        ["discord-relay.speakingEventDebounceMs", { scope: "world" }],
      ]),
      registerMenu() {},
      register(mod, key, def) { hookDefs.set(key, def); },
      get(mod, key) { return settingsStore.get(key); },
      async set(mod, key, val) {
        settingsStore.set(key, val);
        const def = hookDefs.get(key);
        if (def?.onChange) await def.onChange(val);
      },
    },
  };
}

resetEnv();
const { validateSettingUpdate, registerSettings, registerSocket } = await import("../scripts/settings.js");
const { VoiceActivityRelay } = await import("../scripts/bridge/VoiceActivityRelay.js");
const { VoiceChat } = await import("../scripts/bridge/VoiceChat.js");
const { safeAvatarUrl, arraysEqual, requestQuickSettingsUpdate } = await import("../scripts/utils.js");

test("safeAvatarUrl blocks unsafe protocols and preserves https", () => {
  assert.equal(safeAvatarUrl("javascript:alert(1)"), "");
  assert.equal(safeAvatarUrl("http://cdn.discordapp.com/a.png"), "");
  assert.equal(safeAvatarUrl("data:image/svg+xml,<svg/>"), "");
  assert.equal(safeAvatarUrl("not-a-url"), "");
  assert.equal(
    safeAvatarUrl("https://cdn.discordapp.com/avatars/123/abc.png?size=128"),
    "https://cdn.discordapp.com/avatars/123/abc.png?size=128"
  );
});

test("utils: arraysEqual and requestQuickSettingsUpdate null safety", async () => {
  resetEnv();
  assert.equal(arraysEqual([1, 2], [1, 2]), true);
  assert.equal(arraysEqual(null, []), false);
  assert.equal(arraysEqual("ab", "ab"), false);

  await requestQuickSettingsUpdate("relayUserId", null);
  assert.equal(settingsStore.get("relayUserId"), null);
});

test("validateSettingUpdate enforces allowlist, types, and roles", () => {
  resetEnv();
  const gm = game.users.get("gm1");
  const relay = game.users.get("relay1");
  const p2 = game.users.get("player2");

  // Unknown / non-allowlisted key denied even for GM
  assert.equal(validateSettingUpdate("speakingEventDebounceMs", 999, gm, "relay1"), false);
  assert.equal(validateSettingUpdate("__proto__", {}, p2, "relay1"), false);
  assert.equal(validateSettingUpdate("relayUserId", "p2", null, "relay1"), false);

  // Non-relay player cannot hijack relayUserId or rewrite profiles/voice chat
  assert.equal(validateSettingUpdate("relayUserId", "", p2, "relay1"), false);
  assert.equal(validateSettingUpdate("relayUserId", "relay1", p2, "relay1"), false);
  assert.equal(validateSettingUpdate("relayUserId", "player2", p2, "relay1"), true); // self-claim allowed
  assert.equal(validateSettingUpdate("discordUserProfiles", {}, p2, "relay1"), false);
  assert.equal(validateSettingUpdate("discordVoiceChatUserIds", ["1"], p2, "relay1"), false);
  assert.equal(validateSettingUpdate("discordVoiceChatData", {}, p2, "relay1"), false);

  // Current relay user can release self and update voice chat data with valid types
  assert.equal(validateSettingUpdate("relayUserId", "", relay, "relay1"), true);
  assert.equal(validateSettingUpdate("discordUserProfiles", { u1: { nick: "A" } }, relay, "relay1"), true);
  assert.equal(validateSettingUpdate("discordUserProfiles", ["bad"], relay, "relay1"), false);
  assert.equal(validateSettingUpdate("discordVoiceChatUserIds", [123], relay, "relay1"), false);
  assert.equal(validateSettingUpdate("discordVoiceChatUserIds", ["123456"], relay, "relay1"), true);

  // foundryDiscordIdsMap validates string or string[] values
  assert.equal(validateSettingUpdate("foundryDiscordIdsMap", { player2: ["111"] }, p2, "relay1"), true);
  assert.equal(validateSettingUpdate("foundryDiscordIdsMap", { player2: [123] }, p2, "relay1"), false);
});

test("registerSocket fails closed on missing/unknown senderId and unauthorized setSetting", async () => {
  resetEnv();
  registerSocket();

  await globalThis.__socketHandler({ type: "setSetting", key: "speakingEventDebounceMs", data: 5000 }, "player2");
  assert.equal(settingsStore.get("speakingEventDebounceMs"), undefined);

  await globalThis.__socketHandler({ type: "setSetting", key: "discordUserProfiles", data: { evil: true } }, "player2");
  assert.deepEqual(settingsStore.get("discordUserProfiles"), {});

  await globalThis.__socketHandler({ type: "setSetting", key: "relayUserId", data: "" }, undefined);
  assert.equal(settingsStore.get("relayUserId"), "relay1");

  await globalThis.__socketHandler({ type: "setSetting", key: "relayUserId", data: "" }, "unknownUser");
  assert.equal(settingsStore.get("relayUserId"), "relay1");

  await globalThis.__socketHandler({ type: "setSetting", key: "discordVoiceChatUserIds", data: ["100"] }, "relay1");
  assert.deepEqual(settingsStore.get("discordVoiceChatUserIds"), ["100"]);
});

test("discordUserProfiles.onChange is GM-only, non-mutating, and preserves arrays", async () => {
  resetEnv();
  registerSettings();
  const liveMap = { player2: ["OldNick"] };
  settingsStore.set("foundryDiscordIdsMap", liveMap);

  // Non-GM must not trigger migration write
  game.user = game.users.get("player2");
  await game.settings.set("discord-relay", "discordUserProfiles", { "123456789012345678": { nick: "OldNick" } });
  assert.deepEqual(liveMap.player2, ["OldNick"]);

  // GM runs migration without mutating liveMap in place, producing array value
  game.user = game.users.get("gm1");
  await game.settings.set("discord-relay", "discordUserProfiles", { "123456789012345678": { nick: "OldNick" } });
  assert.deepEqual(liveMap.player2, ["OldNick"]);
  assert.deepEqual(settingsStore.get("foundryDiscordIdsMap").player2, ["123456789012345678"]);
});

test("VoiceActivityRelay enforces sender auth, streamkit origin, non-destructive HB merge, and diffStatus", () => {
  resetEnv();
  const posted = [];
  const state = {
    usersStatus: { relay1: { active: true, fresh: true, ageMs: 10 } },
    overlayLastSeenByUserId: { relay1: Date.now() },
    overlayWindowRef: { postMessage: (msg, origin) => posted.push({ msg, origin }) },
  };
  const relay = new VoiceActivityRelay(state);

  // openOverlay rejects invalid guild/channel IDs
  globalThis.window = { open: () => ({ ok: true }) };
  settingsStore.set("discordVoiceChatData", { guild_id: "123/evil", channel_id: "456" });
  assert.equal(relay.openOverlay(), null);
  settingsStore.set("discordVoiceChatData", { guild_id: "123456789012345678", channel_id: "987654321098765432" });
  assert.deepEqual(relay.openOverlay(), { ok: true });

  // DV_HB_REQUEST rejects non-GM sender
  relay.socketHandlers.DV_HB_REQUEST({ usersStatus: { gm1: { active: true, fresh: true } }, hasChanges: true }, "player2");
  assert.equal(posted.length, 0);
  assert.ok(state.usersStatus.relay1);

  // DV_HB_REQUEST from GM uses strict streamkit origin
  relay.socketHandlers.DV_HB_REQUEST({ usersStatus: { gm1: { active: true, fresh: true } }, hasChanges: false }, "gm1");
  assert.equal(posted.length, 1);
  assert.equal(posted[0].origin, "https://streamkit.discord.com");

  // DV_OVERLAY_HB merges only sender entry without wiping other users
  const keepTs = Date.now() - 100;
  state.overlayLastSeenByUserId = { relay1: keepTs };
  state.usersStatus = { relay1: { active: true, fresh: true, ageMs: 100 } };
  const p2Ts = Date.now();
  relay.socketHandlers.DV_OVERLAY_HB({
    ts: p2Ts,
    overlayLastSeenByUserId: { player2: p2Ts }, // would have wiped relay1 previously
    usersStatus: { player2: { active: true, fresh: true } },
    hasChanges: true,
  }, "player2");
  assert.equal(state.overlayLastSeenByUserId.relay1, keepTs);
  assert.equal(state.overlayLastSeenByUserId.player2, p2Ts);
  assert.equal(state.usersStatus.relay1.active, true);
  assert.equal(state.usersStatus.player2.active, true);

  // USER_STATE_UPDATE rejects spoofing another user
  relay.socketHandlers.USER_STATE_UPDATE({ action: "remove", userId: "relay1" }, "player2");
  assert.equal(state.overlayLastSeenByUserId.relay1, keepTs);

  // diffStatus catches newly added active user
  const diff = relay.diffStatus({}, { player2: { active: true, fresh: true } });
  assert.deepEqual(diff.player2, {
    prev: { active: false, fresh: false },
    next: { active: true, fresh: true },
  });

  // DV_SPEAKING rejects non-relay player
  calledHooks.length = 0;
  relay.socketHandlers.DV_SPEAKING({ evt: "SPEAKING_START", data: { user_id: "999" } }, "player2");
  assert.equal(calledHooks.length, 0);
  relay.socketHandlers.DV_SPEAKING({ evt: "SPEAKING_START", data: { user_id: "999" } }, "relay1");
  assert.equal(calledHooks.length, 1);
});

test("VoiceChat.updateVoiceChatData normalizes empty _fullId to null", async () => {
  resetEnv();
  const vc = new VoiceChat({});
  await vc.updateVoiceChatData({ guild_id: null, channel_id: null, voice_states: [] });
  assert.equal(settingsStore.get("discordVoiceChatData")._fullId, null);
});

test("local overlay heartbeat fires USERS_STATUS_CHANGED once on the relay user's own client", () => {
  resetEnv();
  game.user = game.users.get("relay1");
  const state = { usersStatus: {}, overlayLastSeenByUserId: {}, overlayWindowRef: null };
  const relay = new VoiceActivityRelay(state);

  relay._handleOverlayMessage({ origin: "https://streamkit.discord.com", data: { type: "DV_OVERLAY_HB" } });
  assert.equal(state.usersStatus.relay1.active, true);
  assert.equal(state.usersStatus.relay1.fresh, true);
  const fired = calledHooks.filter(h => h.name === "discord-relay.usersStatusChanged");
  assert.equal(fired.length, 1);
  assert.ok(fired[0].args[1].relay1);
  assert.equal(emittedSocket.length, 1);
  assert.deepEqual(Object.keys(emittedSocket[0].msg.data).sort(), ["ts", "userId"]);

  // second heartbeat with unchanged status must not re-fire the hook
  relay._handleOverlayMessage({ origin: "https://streamkit.discord.com", data: { type: "DV_OVERLAY_HB" } });
  assert.equal(calledHooks.filter(h => h.name === "discord-relay.usersStatusChanged").length, 1);

  // wrong origin ignored
  relay._handleOverlayMessage({ origin: "https://evil.example", data: { type: "DV_OVERLAY_HB" } });
  assert.equal(emittedSocket.length, 2);
});

test("foundryDiscordIdsMap rejects unknown foundry user keys", () => {
  resetEnv();
  const p2 = game.users.get("player2");
  assert.equal(validateSettingUpdate("foundryDiscordIdsMap", { ghost: ["1"] }, p2, "relay1"), false);
  assert.equal(validateSettingUpdate("foundryDiscordIdsMap", { player2: ["1"] }, p2, "relay1"), true);
});
