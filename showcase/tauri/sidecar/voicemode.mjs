// Voice mode: how Nova talks. 'classic' is on-device speech-to-text, the text brain, then text-to-speech; 'live' is a
// Gemini Live call (speech to speech). Stored in config as voiceMode; read at startup, flipped from Settings.
export const VOICE_MODES = ['classic', 'live'];
export const DEFAULT_VOICE_MODE = 'classic';
export const DEFAULT_LIVE_MODEL = 'gemini-3.8-live';
export const LIVE_MODELS = [
  { id: 'gemini-4-live', name: 'Gemini 4 Live' },
  { id: 'gemini-3.8-live', name: 'Gemini 3.8 Live' },
  { id: 'gemini-2.5-flash-native-audio-preview-12-2025', name: 'Gemini 2.5 Flash Live' },
  { id: 'gemini-2.0-flash-live-preview-04-09', name: 'Gemini 2.0 Flash Live' },
];

// The active mode: anything but 'live' (a missing field, a hand-edit gone wrong) is Classic.
export const voiceModeOf = (config) => (config?.voiceMode === 'live' ? 'live' : DEFAULT_VOICE_MODE);

// Sets the mode; false (nothing changed) for a value that is not a mode.
export function setVoiceMode(config, mode) {
  if (!VOICE_MODES.includes(mode)) return false;
  config.voiceMode = mode;
  return true;
}

export const liveModelOf = (config) => (LIVE_MODELS.some((m) => m.id === config?.liveModel) ? config.liveModel : DEFAULT_LIVE_MODEL);

export function setLiveModel(config, model) {
  if (!LIVE_MODELS.some((m) => m.id === model)) return false;
  config.liveModel = model;
  return true;
}

// The Gemini Live voice: the one in config, else the Gemini voice the current look speaks in (closest to Nova today).
export const liveVoiceOf = (config, lookVoice) => config?.liveVoice || lookVoice;

// Picks the Live voice (setup's reply step in Live); false (nothing changed) for a name not in the prebuilt list.
export function setLiveVoice(config, voice, voices) {
  if (!voices.some((v) => v.id === voice)) return false;
  config.liveVoice = voice;
  return true;
}
