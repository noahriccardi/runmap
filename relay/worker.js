// Optional sign-in relay for Cloudflare Workers (free plan). Only needed if Strava refuses
// sign-in from web pages. It passes the sign-in request on to Strava and stores nothing.
const SITE = "https://noahriccardi.github.io";      // where your RunMap lives

export default {
  async fetch(request) {
    const headers = { "Access-Control-Allow-Origin": SITE, "Content-Type": "application/json" };
    if (request.method !== "POST" || request.headers.get("Origin") !== SITE) {
      return new Response('{"message":"not allowed"}', { status: 403, headers });
    }
    const reply = await fetch("https://www.strava.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: await request.text(),
    });
    return new Response(await reply.text(), { status: reply.status, headers });
  },
};
