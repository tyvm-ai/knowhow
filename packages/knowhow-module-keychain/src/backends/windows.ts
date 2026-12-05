import { findBinary, firstLine, run } from "../exec";
import { KeychainBackend, validateName } from "./types";

const LOAD_VAULT =
  "$ErrorActionPreference='Stop';" +
  "[void][Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime];" +
  "$v=New-Object Windows.Security.Credentials.PasswordVault;";

/**
 * Windows Credential Locker via the PasswordVault WinRT API in PowerShell.
 * Names are validated (no quotes) before being embedded; values go over stdin.
 */
export class WindowsCredentialBackend implements KeychainBackend {
  name = "Windows Credential Locker";

  private bin() {
    return findBinary("powershell") || findBinary("pwsh");
  }

  isAvailable() {
    return process.platform === "win32" && !!this.bin();
  }

  private ps(script: string, input?: string) {
    return run(this.bin()!, ["-NoProfile", "-NonInteractive", "-Command", script], { input });
  }

  async get(service: string, account: string) {
    validateName("service", service);
    validateName("account", account);
    const r = await this.ps(
      LOAD_VAULT +
        `try{$c=$v.Retrieve('${service}','${account}')}catch{exit 44};` +
        "$c.RetrievePassword();[Console]::Out.Write($c.Password)"
    );
    if (r.code === 44) return undefined;
    if (r.code !== 0) throw new Error(`PasswordVault retrieve failed: ${firstLine(r.stderr)}`);
    return r.stdout;
  }

  async set(service: string, account: string, value: string) {
    validateName("service", service);
    validateName("account", account);
    const r = await this.ps(
      LOAD_VAULT +
        "$p=[Console]::In.ReadToEnd();" +
        `try{$old=$v.Retrieve('${service}','${account}');$v.Remove($old)}catch{};` +
        `$v.Add((New-Object Windows.Security.Credentials.PasswordCredential('${service}','${account}',$p)))`,
      value
    );
    if (r.code !== 0) throw new Error(`PasswordVault add failed: ${firstLine(r.stderr)}`);
  }

  async delete(service: string, account: string) {
    validateName("service", service);
    validateName("account", account);
    const r = await this.ps(
      LOAD_VAULT + `try{$c=$v.Retrieve('${service}','${account}')}catch{exit 44};$v.Remove($c)`
    );
    if (r.code === 44) return false;
    if (r.code !== 0) throw new Error(`PasswordVault remove failed: ${firstLine(r.stderr)}`);
    return true;
  }
}
