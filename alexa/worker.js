// Jarvis Hub - Alexa skill endpoint (Cloudflare Worker, v2). Paste this whole file into your Worker and Deploy.
// Your Jarvis dashboard fills in the private values below. Don't share this file.
const RELAY = "__RELAY__";
const CMD_TOPIC = "__CMD__";
const REPLY_TOPIC = "__REPLY__";
const SECRET = "__SECRET__";
const SKILL_ID = "__SKILLID__"; // only your Alexa skill may use this Worker

const enc = new TextEncoder();
let keyPromise = null;
async function hmac(s) {
  keyPromise = keyPromise || crypto.subtle.importKey("raw", enc.encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", await keyPromise, enc.encode(s));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function speak(text, endSession, reprompt) {
  const response = { outputSpeech: { type: "PlainText", text }, shouldEndSession: endSession };
  if (!endSession) response.reprompt = { outputSpeech: { type: "PlainText", text: reprompt || "Anything else?" } };
  return { version: "1.0", response };
}

// Send one command to Jarvis through the relay and wait for its answer (Alexa allows about 8 seconds).
async function askJarvis(text) {
  const n = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const ts = Math.floor(Date.now() / 1000);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 7000);
  try {
    const sub = await fetch(`${RELAY}/${REPLY_TOPIC}/json?since=${ts - 5}`, { signal: ac.signal, headers: { "User-Agent": "Jarvis-Alexa" } });
    const body = JSON.stringify({ n, ts, t: text, src: "alexa", sig: await hmac(`${n}|${ts}|${text}`) });
    let pub = null;
    for (let tries = 0; tries < 3; tries++) {
      pub = await fetch(`${RELAY}/${CMD_TOPIC}`, { method: "POST", body, headers: { "Content-Type": "text/plain", "User-Agent": "Jarvis-Alexa" }, signal: ac.signal });
      if (pub.ok) break;
      await new Promise((r) => setTimeout(r, 400));
    }
    if (!pub.ok) { ac.abort(); return { say: `The relay refused the message, error ${pub.status}. Try again in a minute.` }; }
    const reader = sub.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          const ev = JSON.parse(line);
          if (ev.event !== "message") continue;
          const m = JSON.parse(ev.message);
          if (m.n === n && m.sig === (await hmac(`${m.n}|${m.say}`))) { ac.abort(); return m; }
        } catch (e) {}
      }
    }
  } catch (e) {
    // timed out or relay unreachable
  } finally {
    clearTimeout(timer);
  }
  return { say: "I sent that to Jarvis, but it didn't answer in time. Check that Server Hub is running on the server PC." };
}

async function handle(event) {
  const req = event.request || {};
  const isNew = !!(event.session && event.session.new);
  if (req.type === "LaunchRequest") return speak("Jarvis here. What do you need?", false, "What should I do?");
  if (req.type === "SessionEndedRequest") return { version: "1.0", response: {} };
  if (req.type !== "IntentRequest") return speak("Okay.", true);

  const name = req.intent.name;
  if (name === "AMAZON.StopIntent" || name === "AMAZON.CancelIntent" || name === "AMAZON.NavigateHomeIntent") return speak("Okay.", true);
  if (name === "AMAZON.HelpIntent") return speak("Tell me things like: turn off all the TVs, lights blue, lock the gaming PC, open Discord on the gaming PC, restart the TV hub, or run goodnight. What should I do?", false);
  if (name === "AMAZON.FallbackIntent") return speak("Sorry, I didn't catch that. Say it again?", false, "What should I do?");

  let text = "";
  if (name === "AMAZON.YesIntent") text = "yes";
  else if (name === "AMAZON.NoIntent") text = "no";
  else {
    const slot = req.intent.slots && req.intent.slots.command;
    text = (slot && slot.value) || "";
  }
  if (!text) return speak("What should I do?", false);

  const reply = await askJarvis(text);
  // "Alexa, ask Jarvis Hub to ..." ends after the answer, unless Jarvis asked a yes/no question.
  // "Alexa, open Jarvis Hub" keeps listening for more commands.
  const end = isNew && !reply.confirm;
  return speak(reply.say || "Done.", end, reply.confirm ? "Say yes or no." : "Anything else?");
}

export default {
  async fetch(request) {
    if (request.method !== "POST") return new Response("Jarvis Hub Alexa endpoint is running.", { headers: { "Content-Type": "text/plain" } });
    let event;
    try { event = await request.json(); } catch (e) { return new Response("bad request", { status: 400 }); }
    const appId = (event.context && event.context.System && event.context.System.application && event.context.System.application.applicationId) ||
      (event.session && event.session.application && event.session.application.applicationId) || "";
    if (SKILL_ID.startsWith("amzn1.") && appId !== SKILL_ID) return new Response("forbidden", { status: 403 });
    const when = Date.parse((event.request && event.request.timestamp) || "");
    if (!when || Math.abs(Date.now() - when) > 150000) return new Response("stale request", { status: 400 });
    const out = await handle(event);
    return new Response(JSON.stringify(out), { headers: { "Content-Type": "application/json;charset=UTF-8" } });
  },
};
