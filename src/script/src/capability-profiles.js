// Missing-field supplements only, checked 2026-10-20. Discovery always comes
// from /models; a missing profile never removes a future ID or invents limits.
// MiMo table updated 2026-10-08: https://mimo.mi.com/docs/quick-start/model
// Exact cloud limits/vision: https://mimo.mi.com/docs/en-US/tokenplan/integration/openclaw
// Additional image IDs, guide updated 2026-09-22:
// https://mimo.mi.com/docs/en-US/quick-start/usage-guide/multimodal-understanding/image-understanding
// Binary thinking default: https://mimo.mi.com/docs/en-US/api/chat
// Speech roles: https://mimo.mi.com/docs/en-US/news/previous-news/v2.5-tts-release
// DeepSeek tools: https://api-docs.deepseek.com/api/create-chat-completion/
const profiles = new Map();
for (const id of ["mimo-v2.6-pro", "mimo-v2.6-flash", "mimo-v2.6-pro-ultraspeed", "mimo-v2.5", "mimo-v2.5-pro"]) {
  profiles.set("mimo/" + id, { capabilities: { chat: true, completion: true, tools: true, thinking: true }, thinking: { values: ["enabled", "disabled"], default: "enabled" } });
}
for (const id of ["mimo-v2.6-pro", "mimo-v2.6-flash"]) Object.assign(profiles.get("mimo/" + id), {
  contextLength: 1048576, maxOutputTokens: 131072, inputModalities: ["text", "image"], outputModalities: ["text"],
  capabilities: { ...profiles.get("mimo/" + id).capabilities, vision: true },
});
for (const id of ["mimo-v2.6-pro-ultraspeed", "mimo-v2.5"]) Object.assign(profiles.get("mimo/" + id), {
  inputModalities: ["text", "image"],
  capabilities: { ...profiles.get("mimo/" + id).capabilities, vision: true },
});
for (const id of ["mimo-v2.5-asr", "mimo-v2.5-tts", "mimo-v2.5-tts-voiceclone", "mimo-v2.5-tts-voicedesign"]) {
  profiles.set("mimo/" + id, { capabilities: { chat: false, completion: false, tools: false, thinking: false } });
}
for (const id of ["deepseek-flash", "deepseek-v4-pro"]) profiles.set("ds/" + id, { capabilities: { chat: true, completion: true, tools: true } });

export function supplementCapabilities(model) {
  const profile = profiles.get(model.id);
  if (!profile) return model;
  const capabilities = { ...model.capabilities };
  for (const [key, value] of Object.entries(profile.capabilities)) capabilities[key] ??= value;
  const thinking = { ...model.thinking };
  if (capabilities.thinking !== false) {
    thinking.values ??= profile.thinking?.values ?? null;
    thinking.default ??= profile.thinking?.default ?? null;
  }
  return { ...model, capabilities, thinking,
    contextLength: model.contextLength ?? profile.contextLength ?? null,
    maxOutputTokens: model.maxOutputTokens ?? profile.maxOutputTokens ?? null,
    inputModalities: model.inputModalities ?? profile.inputModalities ?? null,
    outputModalities: model.outputModalities ?? profile.outputModalities ?? null };
}
