import { execFile } from 'node:child_process';
import { windowsPowerShell } from '../../shared/src/system-tools.ts';
import { promisify } from 'node:util';
import type { Activity } from './policy.ts';

const run = promisify(execFile);
const mac = `ObjC.import('Foundation'); const p = $.NSProcessInfo.processInfo;
JSON.stringify({lowPower: Boolean(p.isLowPowerModeEnabled), thermalPressure: Number(p.thermalState) >= 2})`;
const windows = `
$result = @{}
try {
  $status = [Windows.System.Power.PowerManager, Windows.System.Power, ContentType=WindowsRuntime]::EnergySaverStatus
  $result.lowPower = $status.ToString() -eq 'On'
} catch {}
try {
  $zones = @(Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction Stop |
    Where-Object { $_.CurrentTemperature -gt 0 -and $_.PassiveTripPoint -gt 0 })
  if ($zones.Count -gt 0) {
    $result.thermalPressure = @($zones | Where-Object { $_.CurrentTemperature -ge $_.PassiveTripPoint }).Count -gt 0
  }
} catch {}
$result | ConvertTo-Json -Compress`;

// Both commands only query OS status. The Windows thermal sensor is optional on some devices.
export async function readPowerActivity(signal: AbortSignal): Promise<Pick<Activity, 'lowPower' | 'thermalPressure'> | null> {
  let file: string, args: string[];
  if (process.platform === 'darwin') {
    file = '/usr/bin/osascript';
    args = ['-l', 'JavaScript', '-e', mac];
  } else if (process.platform === 'win32' && process.env.SystemRoot) {
    file = windowsPowerShell;
    args = ['-NoProfile', '-NonInteractive', '-Command', windows];
  } else return null;
  const { stdout } = await run(file, args, { signal, timeout: 4000, maxBuffer: 4096, windowsHide: true });
  const data = JSON.parse(stdout.trim());
  return {
    ...(typeof data.lowPower === 'boolean' && { lowPower: data.lowPower }),
    ...(typeof data.thermalPressure === 'boolean' && { thermalPressure: data.thermalPressure }),
  };
}
