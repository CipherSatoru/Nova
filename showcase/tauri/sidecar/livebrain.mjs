// Nova's own brain inside a Gemini Live call (live.mjs): the same prompt Classic builds, plus a few lines for talking
// out loud, and the same tools. The tools are declared to Gemini here, in one place, and every call Gemini makes runs
// through that tool's own execute, so Allow prompts, allowActions, skipAllow and read-only folders work as in Classic.
// Everything else (the hotkey, playback, captions, the panel) stays with the caller, which hears it through emit():
// every live.mjs event except toolCall/toolCancel (handled here), plus
//   {type:'tool', id, name, args}      a tool started (args as Gemini sent them)
//   {type:'toolEnd', id, name, ok, output}  it finished (ok false: it failed, was refused or was cancelled); output: its
//                                      answer's text or error (none when cancelled)
// A cancelled call (they cut in) is aborted and gets no answer. A picture in a tool's result (a screenshot) goes into
// the call as an image, its text as the answer. news() holds a background agent's report until the call is quiet.
import { toolToJsonSchema } from './schema-sanitize.mjs';
import { unknownToolMessage } from '@kenkaiiii/gg-agent';
import { createLive, val } from './live.mjs';
import { SLOW_TOOLS } from './tools.mjs';

export const LIVE_GUIDANCE = `You're in a live voice call: everything you say is heard out loud, the moment you say it, and they can cut in any time. Talk like on the phone: one to three short sentences, plain words, contractions. No markdown, lists, emoji, links, code, file paths, bracketed cues or tags like [happy]: they'd be read aloud. You DO have full live tool calling in this call — including your own dedicated visible browser (browser_open, browser_snapshot, browser_click, browser_batch, browser_drag, browser_type, browser_scroll, browser_key, browser_eval, browser_tabs, browser_handoff), web_search, web_fetch, take_screenshot, read_window, act_in_app, draw, animate_nova, remember_commitment, remember_fact, search_memory, file/code tools (read_file, find_files, search_files, edit_file, write_file, run_command), MCP connections, and send_agent. NEVER say you don't have tool calls or can't perform actions: call the matching tool right away! CRITICAL BROWSER RULE (prevents hectic voice chatter and double responses): for a single quick page open ("open youtube.com"), call browser_open directly and speak ONCE after it finishes (never narrate twice). For ANY multi-step web task (playing chess on Lichess, navigating multiple pages, filling forms, shopping, multi-click workflows), ALWAYS hand it straight to your dedicated Browser Subagent via send_agent with type "browser" (or subagent "browser") and a complete brief — then say ONE short sentence ("My browser agent is on it.") and keep chatting while it drives Nova Browser smoothly! Never try to click step-by-step inside the voice stream. To wave, celebrate, react with your body, come to the cursor, hide, or change your look or size on screen, call animate_nova instead of writing tags. Name the site, file or app instead. Only say a quick beat ("On it, one sec.") for genuinely long non-blocking tools, and NEVER repeat yourself or give two replies for the same tool result. Never say you don't know something about them before looking it up with your tools (search_memory or their second brain, if they have one). Reply in the language they're speaking and keep that one language for the whole call: never switch because a bit of audio was unclear or sounded foreign, only when they clearly switch themselves. If you're not sure, use English.`;

/** Side-effect UI tools that should execute without prompting Gemini Live to generate a second spoken turn. */
export const SILENT_TOOLS = new Set(['animate_nova', 'plan_steps']);

/** Strips JSON Schema keywords that Gemini Live v1alpha rejects or mishandles (additionalProperties, $schema, unions, bounds). */
export function cleanLiveSchema(node) {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(cleanLiveSchema);
  if (Array.isArray(node.anyOf) && node.anyOf.length) {
    const pick = node.anyOf.find((x) => x && x.type && x.type !== 'null') ?? node.anyOf[0];
    return cleanLiveSchema({ ...pick, ...(node.description ? { description: node.description } : {}) });
  }
  if (Array.isArray(node.oneOf) && node.oneOf.length) {
    const pick = node.oneOf.find((x) => x && x.type && x.type !== 'null') ?? node.oneOf[0];
    return cleanLiveSchema({ ...pick, ...(node.description ? { description: node.description } : {}) });
  }
  const DROP = new Set(['$schema', 'additionalProperties', 'default', 'minItems', 'maxItems', 'minLength', 'maxLength', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'propertyNames', 'const']);
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (DROP.has(k) || v === undefined) continue;
    if (k === 'properties' && v && typeof v === 'object') {
      const props = {};
      for (const [pk, pv] of Object.entries(v)) props[pk] = cleanLiveSchema(pv);
      out.properties = props;
    } else if (k === 'items') {
      out.items = cleanLiveSchema(v);
    } else if (k === 'type' && Array.isArray(v)) {
      out.type = v.find((t) => t !== 'null') ?? 'string';
    } else {
      out[k] = v;
    }
  }
  return out;
}

/** The tools as Live function declarations: [{functionDeclarations}] for the session's config.tools. */
export function liveDeclarations(tools, slow = SLOW_TOOLS) {
  const functionDeclarations = [];
  for (const t of tools) {
    let schema;
    try { schema = cleanLiveSchema(toolToJsonSchema(t, 'gemini')); } catch { continue; } // unconvertible schema: left out
    const nonBlocking = slow.has(t.name) || SILENT_TOOLS.has(t.name);
    functionDeclarations.push({ name: t.name, description: t.description, parametersJsonSchema: schema, ...(nonBlocking ? { behavior: 'NON_BLOCKING' } : {}) });
  }
  return [{ functionDeclarations }];
}

const stripNulls = (v) => (Array.isArray(v) ? v.map(stripNulls)
  : v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, stripNulls(x)])) : v);
const parse = (tool, args) => {
  try { return tool.parameters.parse(args); } catch (first) {
    try { return tool.parameters.parse(stripNulls(args)); } catch { throw first; }
  }
};

// A chosen speech language (a locale like 'ar-SA'), as a prompt line; '' for 'auto'.
export const langLine = (code) => {
  if (!code || code === 'auto') return '';
  let name = code;
  try { name = new Intl.DisplayNames(['en'], { type: 'language' }).of(code) || code; } catch {}
  return `\nThey've set their language to ${name}: reply in it unless they speak another.`;
};

/**
 * tools: the tool array (or a function returning it, read on every connect and call). system: a function returning the
 * prompt Classic would send (personality, memory, second brain, focus, crew). The rest goes to createLive (key, model,
 * voice, connect). speechLang: 'auto' or a locale like 'ar-SA' (a value or a function, read on every connect); a locale
 * is named in the prompt. Native-audio Live models take their language from the conversation and the system
 * instruction (the Live API guide), so it isn't sent as speechConfig.languageCode.
 */
export function createLiveBrain({ emit, tools, system, slow = SLOW_TOOLS, speechLang = 'auto', ...liveOpts }) {
  const running = new Map(); // call id → AbortController
  const held = []; // agent news waiting for a quiet moment
  const quiet = () => live.state === 'listening' && !running.size;
  const flush = () => { while (held.length && quiet()) live.pushNote(held.shift()); };
  const live = createLive({
    ...liveOpts,
    systemInstruction: () => `${val(system) ?? ''}\n\n${LIVE_GUIDANCE}${langLine(val(speechLang))}`,
    tools: () => liveDeclarations(val(tools), slow),
    emit: (e) => {
      if (e.type === 'toolCall') return batch(e.calls);
      if (e.type === 'toolCancel') return e.ids.forEach((id) => running.get(id)?.abort());
      emit(e);
      if (e.type === 'state') flush();
    },
  });

  // Parallel calls in one turn are answered together, one toolResponse per kind once the last of that kind is done:
  // one per result made her answer once per result. The quick (blocking) ones and the slow (NON_BLOCKING) ones go
  // separately, so a slow one never holds back what Gemini is waiting on. toolEnd fires as the answer goes out. A
  // cancelled call is dropped at once (its tool may ignore the abort) and gets no answer.
  function batch(calls) {
    const isNonBlock = (c) => slow.has(c.name) || SILENT_TOOLS.has(c.name);
    for (const group of [calls.filter((c) => !isNonBlock(c)), calls.filter((c) => isNonBlock(c))]) if (group.length) answer(group);
  }
  async function answer(group) {
    const done = (await Promise.all(group.map(run))).filter(Boolean);
    for (const { id, name, ok, response } of done) emit({ type: 'toolEnd', id, name, ok, output: response.output ?? response.error });
    if (done.length) {
      live.respond(done.map(({ id, name, response }) => ({
        id,
        name,
        response,
        ...(SILENT_TOOLS.has(name) ? { scheduling: 'SILENT' } : slow.has(name) ? { scheduling: 'WHEN_IDLE' } : {}),
      })));
    }
    flush();
  }

  async function run({ id, name, args }) {
    const ac = new AbortController();
    running.set(id, ac);
    emit({ type: 'tool', id, name, args });
    const cancelled = new Promise((res) => ac.signal.addEventListener('abort', () => res(null), { once: true }));
    const work = (async () => {
      let response, ok = false;
      try {
        const tool = val(tools).find((t) => t.name === name);
        if (!tool) throw new Error(unknownToolMessage(name, val(tools).map((t) => t.name)));
        const raw = await tool.execute(parse(tool, args), { signal: ac.signal, toolCallId: id });
        const content = typeof raw === 'string' ? raw : raw?.content ?? '';
        const parts = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
        for (const b of parts) if (b.type === 'image' && !ac.signal.aborted) live.pushImage(b.data, b.mediaType);
        const text = parts.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
        response = { output: text };
        ok = true;
      } catch (err) {
        response = { error: err?.message || String(err) };
      }
      running.delete(id);
      if (ac.signal.aborted) flush();
      return ac.signal.aborted ? null : { id, name, ok, response };
    })();
    const r = await Promise.race([work, cancelled]);
    if (!r) emit({ type: 'toolEnd', id, name, ok: false });
    return r;
  }

  return {
    get state() { return live.state; },
    start: () => live.start(),
    stop() {
      live.stop();
      held.length = 0;
      for (const ac of running.values()) ac.abort();
    },
    /** True when nothing is going on in the call: she isn't talking or thinking and no tool is running. */
    quiet,
    /** A background agent's news (newsDesk's enqueue text): into the call now if quiet, else at the next quiet moment. */
    news(text) { held.push(String(text)); flush(); },
    pushAudio: (pcm) => live.pushAudio(pcm),
    pushImage: (data, mimeType) => live.pushImage(data, mimeType),
  };
}
