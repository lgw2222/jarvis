// Jarvis Hub - Alexa skill code (Alexa-hosted, Node.js). No packages needed.
// Your Jarvis dashboard fills in the private relay values below. Don't share this file.
const https = require("https");
const http = require("http");
const crypto = require("crypto");

const RELAY = "__RELAY__";
const CMD_TOPIC = "__CMD__";
const REPLY_TOPIC = "__REPLY__";
const SECRET = "__SECRET__";

const hmac = (s) => crypto.createHmac("sha256", SECRET).update(s).digest("hex");

function speak(text, endSession, reprompt) {
  const response = { outputSpeech: { type: "PlainText", text }, shouldEndSession: endSession };
  if (!endSession) response.reprompt = { outputSpeech: { type: "PlainText", text: reprompt || "Anything else?" } };
  return { version: "1.0", response };
}

// Send one command to Jarvis through the relay and wait for its answer (Alexa allows about 8 seconds).
function askJarvis(text) {
  return new Promise((resolve) => {
    const n = crypto.randomBytes(8).toString("hex");
    const ts = Math.floor(Date.now() / 1000);
    let done = false, sub = null;
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); try { sub && sub.destroy(); } catch (e) {} resolve(r); };
    const timer = setTimeout(() => finish({ say: "I sent that to Jarvis, but it didn't answer in time. Check that Server Hub is running on the server PC." }), 7000);
    const subUrl = new URL(`${RELAY}/${REPLY_TOPIC}/json?since=${ts - 5}`);
    const lib = subUrl.protocol === "https:" ? https : http;
    sub = lib.get(subUrl, { headers: { "User-Agent": "Jarvis-Alexa" } }, (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          try {
            const ev = JSON.parse(line);
            if (ev.event !== "message") continue;
            const m = JSON.parse(ev.message);
            if (m.n === n && m.sig === hmac(`${m.n}|${m.say}`)) finish(m);
          } catch (e) {}
        }
      });
      // subscribed: now send the command
      const body = JSON.stringify({ n, ts, t: text, src: "alexa", sig: hmac(`${n}|${ts}|${text}`) });
      const pubUrl = new URL(`${RELAY}/${CMD_TOPIC}`);
      const pub = lib.request(pubUrl, { method: "POST", headers: { "Content-Type": "text/plain", "Content-Length": Buffer.byteLength(body), "User-Agent": "Jarvis-Alexa" } }, (r) => r.resume());
      pub.on("error", () => finish({ say: "I couldn't reach the Jarvis relay." }));
      pub.end(body);
    });
    sub.on("error", () => finish({ say: "I couldn't reach the Jarvis relay." }));
  });
}

exports.handler = async (event) => {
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
};
