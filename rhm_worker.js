// RHM redeem bot for Cloudflare Workers
// Needs: D1 binding "DB", secrets PUBLIC_KEY and DISCORD_TOKEN
const ROLE_NAME = "Supporter";

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname === "/setup") return setup(env);
    if (request.method !== "POST") return new Response("RHM bot is running");

    const body = await request.text();
    if (!(await verified(request, body, env.PUBLIC_KEY))) {
      return new Response("bad signature", { status: 401 });
    }
    const i = JSON.parse(body);
    if (i.type === 1) return Response.json({ type: 1 }); // Discord's ping

    if (i.type === 2 && i.data.name === "redeem") {
      const input = { type: 4, custom_id: "code", style: 1, max_length: 20 };
      return Response.json({
        type: 9,
        data: { custom_id: "redeem", title: "Redeem", components: [{ type: 18, label: "Code:", component: input }] },
      });
    }
    if (i.type === 2 && i.data.name === "newcode") {
      const code = "RHM-" + crypto.randomUUID().slice(0, 8).toUpperCase();
      await env.DB.prepare("INSERT INTO codes (code, guild) VALUES (?, ?)").bind(code, i.guild_id).run();
      return reply(`New code: \`${code}\``);
    }
    if (i.type === 5) return redeem(i, env);
    return reply("Unknown command.");
  },
};

function reply(content) {
  return Response.json({ type: 4, data: { content, flags: 64 } }); // 64 = only you can see it
}

function api(env, path, method = "GET", body) {
  return fetch("https://discord.com/api/v10" + path, {
    method,
    headers: {
      Authorization: "Bot " + env.DISCORD_TOKEN.trim(),
      "Content-Type": "application/json",
      "User-Agent": "DiscordBot (rhm-bot, 1.0)",
    },
    body: body && JSON.stringify(body),
  });
}

async function redeem(i, env) {
  const field = i.data.components[0];
  const code = (field.component || field.components[0]).value.trim().toUpperCase();
  const user = i.member.user.id;

  const roles = await (await api(env, `/guilds/${i.guild_id}/roles`)).json();
  const role = Array.isArray(roles) && roles.find((r) => r.name === ROLE_NAME);
  if (!role) return reply(`An admin needs to invite the bot and create the "${ROLE_NAME}" role.`);

  // Claim the code in one step so it can't be used twice
  const claim = await env.DB.prepare("UPDATE codes SET used_by = ? WHERE code = ? AND guild = ? AND used_by IS NULL")
    .bind(user, code, i.guild_id).run();
  if (!claim.meta.changes) return reply("That code is wrong or already used.");

  const added = await api(env, `/guilds/${i.guild_id}/members/${user}/roles/${role.id}`, "PUT");
  if (!added.ok) {
    await env.DB.prepare("UPDATE codes SET used_by = NULL WHERE code = ?").bind(code).run();
    return reply("I couldn't give the role. Move the bot's role above the Supporter role.");
  }
  return reply(`You now have the ${ROLE_NAME} role. Thanks for supporting RHM!`);
}

async function setup(env) {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS codes (code TEXT PRIMARY KEY, guild TEXT, used_by TEXT)").run();
  const me = await (await api(env, "/applications/@me")).json();
  if (!me.id) return new Response("Setup failed, check DISCORD_TOKEN: " + JSON.stringify(me));
  const result = await api(env, `/applications/${me.id}/commands`, "PUT", [
    { name: "redeem", description: "Redeem your code", contexts: [0] },
    { name: "newcode", description: "Make a one-time code", contexts: [0], default_member_permissions: "8" },
  ]);
  if (!result.ok) return new Response("Setup failed: " + (await result.text()));
  const invite = `https://discord.com/oauth2/authorize?client_id=${me.id}&scope=bot%20applications.commands&permissions=268435456`;
  return new Response(`<p>Commands added.</p><a href="${invite}">Invite the bot</a>`, {
    headers: { "Content-Type": "text/html" },
  });
}

async function verified(request, body, publicKey) {
  const signature = request.headers.get("x-signature-ed25519");
  const timestamp = request.headers.get("x-signature-timestamp");
  if (!signature || !timestamp) return false;
  const hex = (s) => new Uint8Array(s.match(/../g).map((h) => parseInt(h, 16)));
  const key = await crypto.subtle.importKey("raw", hex(publicKey.trim()), { name: "Ed25519" }, false, ["verify"]);
  return crypto.subtle.verify("Ed25519", key, hex(signature), new TextEncoder().encode(timestamp + body));
}
