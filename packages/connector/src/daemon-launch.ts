import { tr } from "./i18n.ts";
import { spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { home } from "./profile.ts";

/** import失敗も含め、両OSの常駐ログを直近1MiBの一個に保つ。 */
export function daemonBootstrap(entry: string, cwd: string, environment: NodeJS.ProcessEnv = {}) {
  return `Object.assign(process.env,${JSON.stringify(environment)});
const fs=require('node:fs'),file=${JSON.stringify(join(cwd, "daemon.log"))},fallback=process.stderr.write.bind(process.stderr);
process.stderr.write=(chunk,encoding,callback)=>{
  try {
    const limit=1024*1024,next=Buffer.from(chunk,typeof encoding==='string'?encoding:undefined).subarray(-limit);
    const fd=fs.openSync(file,fs.constants.O_CREAT|fs.constants.O_RDWR,0o600);
    try {
      const size=fs.fstatSync(fd).size,keep=Math.min(size,limit-next.length),data=Buffer.alloc(keep+next.length);
      const read=keep?fs.readSync(fd,data,0,keep,size-keep):0;
      next.copy(data,read);
      fs.writeFileSync(fd,data.subarray(0,read+next.length));
      fs.ftruncateSync(fd,read+next.length);
    } finally { fs.closeSync(fd); }
  } catch { try { fallback('approval-box: daemon log write failed\\n'); } catch {} }
  if(typeof encoding==='function')encoding();else if(typeof callback==='function')callback();
  return true;
};
process.argv=[process.execPath,${JSON.stringify(entry)},'daemon'];
import(require('node:url').pathToFileURL(${JSON.stringify(entry)}).href).catch(error=>{process.stderr.write(String(error)+'\\n');process.exit(1);});`;
}

/** CIMの子はSSHセッションのJobに所属させず、状態とCLI探索に必要な環境だけ渡す。 */
export function windowsDaemonLaunchScript(executable: string, entry: string, cwd: string, environment: NodeJS.ProcessEnv) {
  const env = Object.fromEntries(["APPROVAL_BOX_HOME", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PATH", "CODEX_HOME", "GROK_HOME", "CODEX_BIN"].flatMap(key => environment[key] === undefined ? [] : [[key, environment[key]]]));
  const bootstrap = daemonBootstrap(entry, cwd, env);
  // 引数に埋め込むJSはbase64にし、ユーザーのpathをshellとして解釈させない。
  const command = `"${executable}" -e "eval(Buffer.from('${Buffer.from(bootstrap).toString("base64")}','base64').toString())"`;
  const literal = (s: string) => `'${s.replaceAll("'", "''")}'`;
  return `$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';$startup=New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0};$result=Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=${literal(command)};CurrentDirectory=${literal(cwd)};ProcessStartupInformation=$startup};if($result.ReturnValue -ne 0){throw ('daemon creation failed: '+$result.ReturnValue)};$result.ProcessId`;
}

/** 常駐の起動はこのadapterが所有する。WindowsのSSH終了にも背景processを残す。 */
export function launchDaemon(executable: string, entry: string, cwd: string) {
  if (process.platform === "win32") {
    const script = windowsDaemonLaunchScript(executable, entry, cwd, { ...process.env, APPROVAL_BOX_HOME: resolve(home()) });
    const result = spawnSync("pwsh.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { cwd, windowsHide: true, encoding: "utf8", timeout: 15_000 });
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") throw new Error(tr("PowerShell 7（pwsh.exe）が見つかりません。標準PATHにPowerShell 7を導入してください。", "PowerShell 7 (pwsh.exe) was not found. Install PowerShell 7 on the standard PATH."));
    if (result.error || result.status !== 0 || !/^\s*\d+\s*$/.test(result.stdout ?? "")) throw new Error(tr(`Windowsの常駐起動に失敗しました（${result.error?.message ?? `exit ${result.status}`}）`, `Starting the Windows background process failed (${result.error?.message ?? `exit ${result.status}`})`));
    return;
  }
  const file = join(cwd, "daemon.log");
  const child = spawn(executable, ["-e", daemonBootstrap(entry, cwd)], { cwd, detached: true, stdio: "ignore", windowsHide: true });
  // 起動先が無い時、spawnは後から error を出す。受け手が無いと、呼び出した側のprocess（会話のMCP）ごと落ちる。名前を付けて記録する。
  child.on("error", error => {
    const line = `approval-box: 配送デーモンを起動できません（DAEMON_LAUNCH_FAILED）: ${executable}: ${error.message}\n`;
    try { writeFileSync(file, Buffer.from(`${new Date().toISOString()} ${line}`).subarray(-1024 * 1024), { mode: 0o600 }); } catch { /* 記録先が無くても、下のstderrへは出す */ }
    process.stderr.write(line);
  });
  child.unref();
}
