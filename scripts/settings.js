import { MODULE_ID, HOOKS } from "./const.js";
import { getSettings, isObject, isPlainObject, requestSettingsUpdate } from "./utils.js";
import { DiscordBridge } from "./bridge/DiscordBridge.js";

const RELAY_WORLD_SETTINGS = new Set([
  "relayUserId",
  "discordUserProfiles",
  "foundryDiscordIdsMap",
  "discordVoiceChatUserIds",
  "discordVoiceChatData",
]);

export function validateSettingUpdate(key, data, sender, currentRelayId) {
  if (!sender || !RELAY_WORLD_SETTINGS.has(key)) return false;
  const senderId = sender.id;
  const isGM = Boolean(sender.isGM);
  const isRelay = Boolean(currentRelayId && senderId === currentRelayId);

  if (key === "relayUserId") {
    if (typeof data !== "string") return false;
    return isGM || data === senderId || (data === "" && isRelay);
  }
  if (key === "discordVoiceChatUserIds") {
    if (!Array.isArray(data) || !data.every(id => typeof id === "string")) return false;
    return isGM || isRelay;
  }
  if (key === "discordUserProfiles" || key === "discordVoiceChatData") {
    if (!isPlainObject(data)) return false;
    return isGM || isRelay;
  }
  if (key === "foundryDiscordIdsMap") {
    // Open to every player by design: the (unrestricted) mapping menu lets players link
    // Discord accounts. Only shape is validated and keys must be real Foundry users.
    if (!isPlainObject(data)) return false;
    if (!Object.keys(data).every(id => game.users?.get?.(id))) return false;
    return Object.values(data).every(v =>
      typeof v === "string" || (Array.isArray(v) && v.every(id => typeof id === "string"))
    );
  }
  return false;
}

export function registerSettings() {
  const loc = key => `${MODULE_ID}.settings.${key}`;

  game.settings.registerMenu(MODULE_ID, "openRelayMenu", {
    name: loc("openRelayMenu"),
    hint: loc("openRelayMenuHint"),
    label: loc("openRelayMenuButton"),
    icon: "fa-solid fa-tower-broadcast",
    type: class extends foundry.applications.api.ApplicationV2 {
      static DEFAULT_OPTIONS = { tags: ["discord-relay"] };
      async render() { DiscordBridge.discordMenu.open({ page: "relay" }); }
    },
    restricted: false,
  });

  game.settings.registerMenu(MODULE_ID, "openGuideMenu", {
    name: loc("openGuideMenu"),
    hint: loc("openGuideMenuHint"),
    label: loc("openGuideMenuButton"),
    icon: "fa-solid fa-book-open",
    type: class extends foundry.applications.api.ApplicationV2 {
      static DEFAULT_OPTIONS = { tags: ["discord-relay"] };
      async render() { DiscordBridge.discordMenu.open({ page: "guide" }); }
    },
    restricted: false,
  });

  game.settings.register(MODULE_ID, "relayUserId", {
    name: loc("relayUserId"),
    hint: loc("relayUserIdHint"),
    scope: "world", config: false, type: String, default: "",
    onChange: () => Hooks.callAll(HOOKS.RENDER_LISTS),
  });

  game.settings.register(MODULE_ID, "overlayPopup", {
    name: loc("overlayPopup"),
    hint: loc("overlayPopupHint"),
    scope: "client", config: true, type: String,
    choices: {
      tab:    loc("overlayPopupTab"),
      window: loc("overlayPopupWindow"),
    },
    default: "tab",
  });

  game.settings.register(MODULE_ID, "autoStart", {
    name: loc("autoStart"),
    hint: loc("autoStartHint"),
    scope: "client", config: true, type: Boolean, default: false,
  });

  game.settings.register(MODULE_ID, "discordUserProfiles", {
    scope: "world", config: false, type: Object, default: {},
    onChange: async (value) => {
      Hooks.callAll(HOOKS.RENDER_LISTS);
      if (!game.user?.isGM || !isPlainObject(value)) return;
      const map      = getSettings("foundryDiscordIdsMap", true);
      if (!isPlainObject(map)) return;
      const profiles = Object.entries(value)
        .filter(([, p]) => isPlainObject(p))
        .map(([userId, p]) => ({ ...p, userId }));
      let changed    = false;
      const resolveId = (ref) => {
        if (typeof ref !== "string") return ref;
        const match = profiles.find(p => p.nick === ref || p.username === ref);
        if (match && match.userId !== ref) { changed = true; return match.userId; }
        return ref;
      };
      for (const [foundryId, entry] of Object.entries(map)) {
        if (Array.isArray(entry)) {
          map[foundryId] = entry.map(resolveId);
        } else if (typeof entry === "string") {
          map[foundryId] = resolveId(entry);
        }
      }
      if (changed) await requestSettingsUpdate("foundryDiscordIdsMap", map);
    },
  });

  game.settings.register(MODULE_ID, "foundryDiscordIdsMap", {
    scope: "world", config: false, type: Object, default: {},
    onChange: () => Hooks.callAll(HOOKS.RENDER_LISTS),
  });

  game.settings.register(MODULE_ID, "discordVoiceChatUserIds", {
    scope: "world", config: false, type: Array, default: [],
    onChange: () => Hooks.callAll(HOOKS.RENDER_LISTS),
  });

  game.settings.register(MODULE_ID, "discordVoiceChatData", {
    scope: "world", config: false, type: Object, default: {},
    onChange: (data) => {
      Hooks.callAll(HOOKS.RENDER_LISTS);
      if (!DiscordBridge.state.messageListenerInstalled) return;
      if (data.guild_id && data.channel_id) {
        DiscordBridge.voiceActivityRelay.installOverlayListener();
      } else {
        DiscordBridge.voiceActivityRelay.uninstallOverlayListener();
      }
    },
  });

  game.settings.register(MODULE_ID, "speakingEventDebounceMs", {
    scope: "world", config: false, type: Number, default: 0,
  });

  game.settings.register(MODULE_ID, "browserOpeningLocation", {
    scope: "client", config: false, type: String,
    enum: ["tab", "window"], default: "tab",
    onChange: () => Hooks.callAll(HOOKS.RENDER_LISTS),
  });
}

export function registerSocket() {
  game.socket.on(`module.${MODULE_ID}`, async (msg, senderId) => {
    if (!isObject(msg) || typeof msg.type !== "string") return;
    const sender = senderId ? (game.users?.get(senderId) ?? null) : null;
    if (!sender) return;
    const { type, key, data } = msg;

    if (type === "setSetting") {
      if (!game.user?.isGM) return;
      const currentRelayId = getSettings("relayUserId", false);
      if (!validateSettingUpdate(key, data, sender, currentRelayId)) {
        console.warn(`DRL: rejected unauthorized setSetting [${key}] from ${senderId}`);
        return;
      }
      await game.settings.set(MODULE_ID, key, data);
      return;
    }

    if (type === "DiscordRelayMessage") {
      const handler = DiscordBridge.voiceActivityRelay.socketHandlers[key];
      if (typeof handler !== "function") return;
      try { handler(data, senderId); } catch (err) {
        console.warn(`DRL: socket handler failed [${key}]:`, err);
      }
    }
  });
}