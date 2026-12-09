import {
  CHATGPT_DEFAULT_PORT,
  CHATGPT_MANAGE_USAGE_URL,
  getChatGptStatus,
  loginChatGpt,
  logoutChatGpt,
} from "../auth/chatgptPlan";

function printStatus() {
  const s = getChatGptStatus();
  if (!s.signedIn) {
    console.log("ChatGPT: not signed in. Run `knowhow login chatgpt` to continue with ChatGPT.");
    if (s.email) console.log(`Last account: ${s.email}`);
    return;
  }
  console.log(`ChatGPT: signed in${s.email ? ` as ${s.email}` : ""}`);
  console.log(
    s.planUsage
      ? "✅ Using ChatGPT plan (provider: chatgpt)"
      : "⚠️  Plan usage not granted. Run `knowhow login chatgpt --reconsent`."
  );
  if (s.expiresAt) {
    console.log(`Access token expires: ${new Date(s.expiresAt).toLocaleString()} (auto-refreshed)`);
  }
  console.log(`Manage usage: ${CHATGPT_MANAGE_USAGE_URL}`);
  console.log(`Registration: ${s.authFile}`);
  if (s.tokenRefs.length) console.log(`Tokens: ${s.tokenRefs.join(", ")}`);
}

export async function runChatGptLogin(options: {
  status?: boolean;
  reconsent?: boolean;
  port?: string;
}) {
  if (options.status) {
    printStatus();
    return;
  }
  const port = options.port !== undefined ? Number(options.port) : CHATGPT_DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid --port '${options.port}'`);
  }
  console.log("Continue with ChatGPT: approve Knowhow in your browser to use your ChatGPT plan.");
  const profile = await loginChatGpt({ reconsent: options.reconsent, port });
  console.log(`\n✅ Signed in with ChatGPT${profile.email ? ` as ${profile.email}` : ""}`);
  printStatus();
  console.log('\nTry it: knowhow agent --provider chatgpt --model <model> --input "hello"');
}

export async function runChatGptLogout() {
  const { revoked, email } = await logoutChatGpt();
  console.log(
    `Signed out of ChatGPT${email ? ` (${email})` : ""}${revoked ? "; refresh token revoked" : ""}.`
  );
}
