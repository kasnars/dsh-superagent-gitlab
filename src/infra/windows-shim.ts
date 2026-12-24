/** Native Windows shim: no cmd.exe, shell expansion, or reliance on PATHEXT scripts. */
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
const exec = promisify(execFile)
export const WINDOWS_MARKER = 'dsh-superagent-owned-windows-shim:'
const literal = (text: string): string => 'System.Text.Encoding.UTF8.GetString(System.Convert.FromBase64String("' + Buffer.from(text).toString('base64') + '"))'
export function windowsShimSource(program: string | undefined, env: Record<string, string>, message: string, dir: string): string {
  const statements = Object.entries(env).map(([key, value]) => `p.EnvironmentVariables[${literal(key)}] = ${literal(value)};`).join('\n')
  // Windows CRT quoting, including quotes, empty args, and trailing backslashes.
  // Use inherited standard handles so git credential helper stdin/stdout remain intact.
  return `using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Reflection;
[assembly: AssemblyDescription("DSH_MARKER")]
/** A native launcher for one isolated command. */
class Shim {
 static string Quote(string arg) {
   StringBuilder b = new StringBuilder();
   b.Append('"');
   int n = 0;
   foreach (char c in arg) {
     if (c == (char)92) { n++; continue; }
     if (c == '"') { b.Append((char)92, n * 2 + 1); b.Append(c); }
     else { b.Append((char)92, n); b.Append(c); }
     n = 0;
   }
   b.Append((char)92, n * 2); b.Append('"'); return b.ToString();
 }
 static int Main(string[] args) {
   try {
     ${program ? `ProcessStartInfo p = new ProcessStartInfo(${literal(program)});
     p.UseShellExecute = false;
     p.Arguments = String.Join(" ", Array.ConvertAll(args, Quote));
     string self = ${literal(dir)};
     string path = Environment.GetEnvironmentVariable("PATH") ?? "";
     p.EnvironmentVariables["PATH"] = String.Join(";", Array.FindAll(path.Split(';'), delegate(string item) {
       try { return !String.Equals(Path.GetFullPath(item.Trim('"')).TrimEnd((char)92), Path.GetFullPath(self).TrimEnd((char)92), StringComparison.OrdinalIgnoreCase); }
       catch { return true; }
     }));
     ${statements}
     using (Process child = Process.Start(p)) { child.WaitForExit(); return child.ExitCode; }` : `Console.Error.WriteLine(${literal(message)}); return 1;`}
   } catch (Exception e) { Console.Error.WriteLine("dsh-superagent shim: " + e.Message); return 1; }
 }
}
`
}
export async function isWindowsShim(file: string): Promise<boolean> {
  const data = await readFile(file)
  return data.subarray(0, 2).toString() === 'MZ' && data.includes(Buffer.from(WINDOWS_MARKER))
}
/** Compile to a temporary EXE in the same directory and publish atomically; leave unchanged executables alone. */
export async function writeWindowsShim(file: string, body: string): Promise<void> {
  const digest = WINDOWS_MARKER + createHash('sha256').update(body).digest('hex')
  try { if ((await readFile(file)).includes(Buffer.from(digest))) return } catch { /* not yet written */ }
  const source = file + '.' + process.pid + '.cs'
  const output = file + '.' + process.pid + '.exe'
  const root = process.env.SystemRoot ?? 'C:\\Windows'
  const compiler = join(root, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe')
  await writeFile(source, body.replace('DSH_MARKER', digest), { flag: 'wx' })
  try {
    await exec(compiler, ['/nologo', '/target:exe', '/out:' + output, source], { windowsHide: true })
    await rename(output, file)
  } finally {
    await rm(source, { force: true })
    await rm(output, { force: true })
  }
}
