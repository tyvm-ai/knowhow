import { Command } from "commander";
import { getConfig } from "../config";
import { getActiveRemote, getRemoteByName } from "../remotes";
import { KnowhowRemote } from "../types";
import { listUserOrgs, login, matchOrg } from "../login";
import { KnowhowSimpleClient } from "../services/KnowhowClient";

/** Orgs for the remote; the client renews an expired JWT with the CLI key when it can. */
function fetchOrgs(remote: KnowhowRemote) {
  const client = new KnowhowSimpleClient(remote.apiUrl);
  return listUserOrgs(remote, async () => {
    await client.checkJwt();
    return client.me();
  });
}

/** Print user-facing errors (unknown/ambiguous org, unknown remote) without a stack trace. */
function friendly<A extends unknown[]>(fn: (...args: A) => Promise<void>) {
  return async (...args: A) => {
    try {
      await fn(...args);
    } catch (error: any) {
      console.error(error?.message || String(error));
      process.exit(1);
    }
  };
}

async function selectRemote(remoteName?: string): Promise<KnowhowRemote> {
  const config = await getConfig();
  if (!remoteName) return getActiveRemote(config);
  const remote = getRemoteByName(config, remoteName);
  if (!remote) {
    throw new Error(`Unknown remote '${remoteName}'. Add it with: knowhow remote add ${remoteName} <api-url>`);
  }
  return remote;
}

export function addOrgCommand(program: Command): void {
  const command = program
    .command("org")
    .alias("orgs")
    .description("List and switch the organization the CLI is logged in to");

  command
    .command("list")
    .alias("ls")
    .description("List your organizations (* marks the current one)")
    .option("--remote <name>", "Use a named remote instead of the active one")
    .action(friendly(async (options: { remote?: string }) => {
      const remote = await selectRemote(options.remote);
      const orgs = await fetchOrgs(remote);
      if (orgs.length === 0) {
        console.log("You are not a member of any organization.");
        return;
      }
      for (const org of orgs) {
        console.log(`${org.current ? "*" : " "} ${org.name} - ${org.id}`);
      }
    }));

  command
    .command("use")
    .alias("switch")
    .description("Switch to an organization (by name or id) and save it on the remote")
    .argument("<org>", "Organization name or id")
    .option("--remote <name>", "Use a named remote instead of the active one")
    .option("-i, --identity <path>", "Ed25519 private key to use for public-key login")
    .action(friendly(async (query: string, options: { remote?: string; identity?: string }) => {
      const remote = await selectRemote(options.remote);
      const orgs = await fetchOrgs(remote);
      const target = matchOrg(orgs, query);
      if (target.current) {
        console.log(`Already using ${target.name} - ${target.id}.`);
        return;
      }
      // Key login for the target org; if this key isn't registered there, login falls back to the browser with
      // the org preselected (and registers the key for that org, so later logins and renewals stay key-based).
      await login(false, options.identity, remote.apiUrl, remote.name, { org: target.id });
    }));
}
