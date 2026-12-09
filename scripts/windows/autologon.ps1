param(
  [Parameter(Mandatory = $true)]
  [ValidateSet("status", "set", "arm", "arm_and_reboot", "disarm", "clear", "reconnect_console")]
  [string]$Action,
  [string]$Root = "",
  [string]$Username = "",
  [string]$Domain = "",
  [string]$LocalUsername = "",
  [string]$PasswordEnvVar = "",
  [int]$RebootDelaySeconds = 3,
  [switch]$LockAfterLogon,
  [switch]$KeepLockFlag,
  [switch]$SkipVerify,
  [switch]$Json
)

$ErrorActionPreference = "Stop"

if (-not $Root) {
  $Root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\.."))
}
$dataDir = Join-Path $Root "data"
$metaPath = Join-Path $dataDir "autologon-meta.json"
$armedPath = Join-Path $dataDir "autologon-armed.json"
$lockFlagPath = Join-Path $dataDir "autologon-lock-once.flag"
$winlogonReg = "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon"
$winlogonPolicyReg = "HKLM:\SOFTWARE\Policies\Microsoft\Windows NT\CurrentVersion\Winlogon"
$passwordLessReg = "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\PasswordLess\Device"
$vaultSecretName = "L`$NomsodMcpAutoLogon"
$winlogonSecretName = "DefaultPassword"
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

$lsaTypeSource = @"
using System;
using System.Runtime.InteropServices;

public static class NomsodLsaSecret
{
    [StructLayout(LayoutKind.Sequential)]
    private struct LSA_UNICODE_STRING
    {
        public ushort Length;
        public ushort MaximumLength;
        public IntPtr Buffer;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct LSA_OBJECT_ATTRIBUTES
    {
        public int Length;
        public IntPtr RootDirectory;
        public IntPtr ObjectName;
        public uint Attributes;
        public IntPtr SecurityDescriptor;
        public IntPtr SecurityQualityOfService;
    }

    private const uint POLICY_CREATE_SECRET = 0x00000020;
    private const uint POLICY_GET_PRIVATE_INFORMATION = 0x00000004;
    private const uint STATUS_OBJECT_NAME_NOT_FOUND = 0xC0000034;

    [DllImport("advapi32.dll", SetLastError = true, PreserveSig = true)]
    private static extern uint LsaOpenPolicy(
        IntPtr SystemName,
        ref LSA_OBJECT_ATTRIBUTES ObjectAttributes,
        uint DesiredAccess,
        out IntPtr PolicyHandle);

    [DllImport("advapi32.dll", SetLastError = true, PreserveSig = true)]
    private static extern uint LsaStorePrivateData(
        IntPtr PolicyHandle,
        ref LSA_UNICODE_STRING KeyName,
        IntPtr PrivateData);

    [DllImport("advapi32.dll", SetLastError = true, PreserveSig = true)]
    private static extern uint LsaRetrievePrivateData(
        IntPtr PolicyHandle,
        ref LSA_UNICODE_STRING KeyName,
        out IntPtr PrivateData);

    [DllImport("advapi32.dll", PreserveSig = true)]
    private static extern uint LsaFreeMemory(IntPtr Buffer);

    [DllImport("advapi32.dll", PreserveSig = true)]
    private static extern uint LsaClose(IntPtr ObjectHandle);

    [DllImport("advapi32.dll", PreserveSig = true)]
    private static extern uint LsaNtStatusToWinError(uint Status);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool LogonUserW(
        string lpszUsername,
        string lpszDomain,
        string lpszPassword,
        int dwLogonType,
        int dwLogonProvider,
        out IntPtr phToken);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    private static LSA_UNICODE_STRING AllocLsaString(string value)
    {
        var s = new LSA_UNICODE_STRING();
        s.Buffer = Marshal.StringToHGlobalUni(value);
        s.Length = (ushort)(value.Length * 2);
        s.MaximumLength = (ushort)((value.Length + 1) * 2);
        return s;
    }

    private static void FreeLsaString(ref LSA_UNICODE_STRING s)
    {
        if (s.Buffer != IntPtr.Zero)
        {
            // Zero memory before freeing to avoid lingering plaintext password bytes.
            byte[] zeros = new byte[s.MaximumLength];
            Marshal.Copy(zeros, 0, s.Buffer, zeros.Length);
            Marshal.FreeHGlobal(s.Buffer);
            s.Buffer = IntPtr.Zero;
        }
        s.Length = 0;
        s.MaximumLength = 0;
    }

    private static IntPtr OpenPolicy(uint access)
    {
        var attrs = new LSA_OBJECT_ATTRIBUTES();
        attrs.Length = Marshal.SizeOf(typeof(LSA_OBJECT_ATTRIBUTES));
        IntPtr handle;
        uint status = LsaOpenPolicy(IntPtr.Zero, ref attrs, access, out handle);
        if (status != 0)
        {
            uint winErr = LsaNtStatusToWinError(status);
            throw new InvalidOperationException("LsaOpenPolicy failed (Win32 error " + winErr + "). Run as Administrator or SYSTEM.");
        }
        return handle;
    }

    public static void SetSecret(string keyName, string secretValue)
    {
        IntPtr policy = OpenPolicy(POLICY_CREATE_SECRET);
        var key = AllocLsaString(keyName);
        IntPtr dataStructPtr = IntPtr.Zero;
        var val = new LSA_UNICODE_STRING();
        try
        {
            if (secretValue != null)
            {
                val = AllocLsaString(secretValue);
                dataStructPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(LSA_UNICODE_STRING)));
                Marshal.StructureToPtr(val, dataStructPtr, false);
            }
            uint status = LsaStorePrivateData(policy, ref key, dataStructPtr);
            if (status != 0)
            {
                if (secretValue == null && status == STATUS_OBJECT_NAME_NOT_FOUND)
                {
                    return;
                }
                uint winErr = LsaNtStatusToWinError(status);
                throw new InvalidOperationException("LsaStorePrivateData failed for " + keyName + " (Win32 error " + winErr + ").");
            }
        }
        finally
        {
            if (dataStructPtr != IntPtr.Zero) Marshal.FreeHGlobal(dataStructPtr);
            FreeLsaString(ref val);
            FreeLsaString(ref key);
            LsaClose(policy);
        }
    }

    public static string GetSecret(string keyName)
    {
        IntPtr policy = OpenPolicy(POLICY_GET_PRIVATE_INFORMATION);
        var key = AllocLsaString(keyName);
        IntPtr dataPtr = IntPtr.Zero;
        try
        {
            uint status = LsaRetrievePrivateData(policy, ref key, out dataPtr);
            if (status == STATUS_OBJECT_NAME_NOT_FOUND || dataPtr == IntPtr.Zero)
            {
                return null;
            }
            if (status != 0)
            {
                uint winErr = LsaNtStatusToWinError(status);
                throw new InvalidOperationException("LsaRetrievePrivateData failed for " + keyName + " (Win32 error " + winErr + ").");
            }
            var data = (LSA_UNICODE_STRING)Marshal.PtrToStructure(dataPtr, typeof(LSA_UNICODE_STRING));
            if (data.Buffer == IntPtr.Zero || data.Length == 0) return "";
            return Marshal.PtrToStringUni(data.Buffer, data.Length / 2);
        }
        finally
        {
            if (dataPtr != IntPtr.Zero) LsaFreeMemory(dataPtr);
            FreeLsaString(ref key);
            LsaClose(policy);
        }
    }

    public static bool HasSecret(string keyName)
    {
        string value = GetSecret(keyName);
        return !string.IsNullOrEmpty(value);
    }

    public static int VerifyCredentials(string username, string domain, string password)
    {
        IntPtr token = IntPtr.Zero;
        // LOGON32_LOGON_INTERACTIVE = 2, LOGON32_PROVIDER_DEFAULT = 0
        bool ok = LogonUserW(username, string.IsNullOrEmpty(domain) ? null : domain, password, 2, 0, out token);
        if (ok)
        {
            if (token != IntPtr.Zero) CloseHandle(token);
            return 0;
        }
        return Marshal.GetLastWin32Error();
    }
}
"@

function Ensure-LsaType {
  if (-not ([System.Management.Automation.PSTypeName]"NomsodLsaSecret").Type) {
    Add-Type -TypeDefinition $lsaTypeSource -Language CSharp | Out-Null
  }
}

function Test-IsElevated {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  $p = New-Object Security.Principal.WindowsPrincipal($id)
  return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -or $id.User.Value -eq "S-1-5-18"
}

function Test-IsSystem {
  return ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value -eq "S-1-5-18")
}

function Get-SystemBootId {
  try {
    $os = Get-CimInstance -ClassName Win32_OperatingSystem -ErrorAction Stop
    if ($os -and $os.LastBootUpTime) {
      return ([DateTime]$os.LastBootUpTime).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
    }
  } catch {}
  return ""
}

function Read-JsonOrNull([string]$path) {
  if (-not (Test-Path $path)) { return $null }
  try {
    return ([IO.File]::ReadAllText($path, [Text.Encoding]::UTF8) | ConvertFrom-Json)
  } catch {
    return $null
  }
}

function Write-JsonAtomic([string]$path, $obj) {
  New-Item -ItemType Directory -Force -Path (Split-Path $path -Parent) | Out-Null
  $tmp = "$path.$([guid]::NewGuid().ToString('N')).tmp"
  [IO.File]::WriteAllText($tmp, ($obj | ConvertTo-Json -Depth 5) + "`n", $utf8NoBom)
  Move-Item -LiteralPath $tmp -Destination $path -Force
}

function Get-BootTasksStatus {
  $result = [ordered]@{}
  $isElevated = Test-IsElevated
  foreach ($name in @("NomsodMCP-BootAgent", "NomsodMCP-BootSupervisor", "NomsodMCP-BootCloudflared")) {
    try {
      $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
      if ($task) {
        $result[$name] = [string]$task.State
      } elseif (-not $isElevated) {
        $prevEap = $ErrorActionPreference
        try {
          $ErrorActionPreference = "Continue"
          $probe = (& schtasks.exe /Query /TN $name 2>&1 | Out-String)
          $code = $LASTEXITCODE
        } finally {
          $ErrorActionPreference = $prevEap
        }
        if ($code -eq 0) {
          $result[$name] = "Installed"
        } elseif ($probe -match 'Access is denied') {
          $result[$name] = "Installed (SYSTEM)"
        } else {
          $result[$name] = "NotInstalled"
        }
      } else {
        $result[$name] = "NotInstalled"
      }
    } catch {
      $result[$name] = "Unknown"
    }
  }
  return $result
}

function Get-ActiveInteractiveSessions {
  $sessions = @()
  try {
    $explorers = @(Get-Process -Name explorer -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 })
    $sessions = @($explorers | Select-Object -ExpandProperty SessionId -Unique | Sort-Object)
  } catch {}
  return $sessions
}

function Get-AutoLogonStatus {
  $meta = Read-JsonOrNull $metaPath
  $armedInfo = Read-JsonOrNull $armedPath
  $wl = Get-ItemProperty -Path $winlogonReg -ErrorAction SilentlyContinue
  $pl = Get-ItemProperty -Path $passwordLessReg -ErrorAction SilentlyContinue

  $lsaConfigured = $null
  $winlogonSecretSet = $null
  if (Test-IsElevated) {
    try {
      Ensure-LsaType
      $lsaConfigured = [NomsodLsaSecret]::HasSecret($vaultSecretName)
      $winlogonSecretSet = [NomsodLsaSecret]::HasSecret($winlogonSecretName)
    } catch {
      $lsaConfigured = $null
      $winlogonSecretSet = $null
    }
  }

  $autoAdminVal = if ($null -ne $wl -and $null -ne $wl.AutoAdminLogon) { [string]$wl.AutoAdminLogon } else { "0" }
  $autoCountVal = if ($null -ne $wl -and $null -ne $wl.AutoLogonCount) { [int]$wl.AutoLogonCount } else { 0 }
  $activeSessions = @(Get-ActiveInteractiveSessions)
  $currentSessionId = [System.Diagnostics.Process]::GetCurrentProcess().SessionId

  return [ordered]@{
    ok = $true
    platform = "win32"
    runningAsSystem = (Test-IsSystem)
    elevated = (Test-IsElevated)
    currentSessionId = $currentSessionId
    isPreLoginMode = ($env:NOMSOD_PRELOGIN_MODE -eq "1" -or $currentSessionId -eq 0)
    activeInteractiveSessions = $activeSessions
    configured = [bool]($meta -and $meta.configured -eq $true -and ($null -eq $lsaConfigured -or $lsaConfigured -eq $true))
    lsaVaultConfigured = $lsaConfigured
    username = if ($meta) { [string]$meta.username } else { $null }
    domain = if ($meta) { [string]$meta.domain } else { $null }
    localUsername = if ($meta) { [string]$meta.localUsername } else { $null }
    principalSource = if ($meta) { [string]$meta.principalSource } else { $null }
    configuredAt = if ($meta) { [string]$meta.configuredAt } else { $null }
    armed = ($autoAdminVal -eq "1" -or $null -ne $armedInfo)
    winlogonAutoAdminLogon = $autoAdminVal
    winlogonAutoLogonCount = $autoCountVal
    winlogonDefaultPasswordInLsa = $winlogonSecretSet
    armedAt = if ($armedInfo) { [string]$armedInfo.armedAt } else { $null }
    lockAfterLogonPending = (Test-Path $lockFlagPath)
    devicePasswordLessBuildVersion = if ($null -ne $pl -and $null -ne $pl.DevicePasswordLessBuildVersion) { [int]$pl.DevicePasswordLessBuildVersion } else { $null }
    bootTasks = (Get-BootTasksStatus)
  }
}

function Emit-Result($obj) {
  if ($Json) {
    Write-Output ($obj | ConvertTo-Json -Depth 6 -Compress)
  } else {
    Write-Output ($obj | ConvertTo-Json -Depth 6)
  }
}

function Invoke-DisarmAutoLogonState {
  param(
    [switch]$PreserveLockFlag
  )
  $armedInfo = Read-JsonOrNull $armedPath
  $meta = Read-JsonOrNull $metaPath
  Ensure-LsaType
  [NomsodLsaSecret]::SetSecret($winlogonSecretName, $null)
  Remove-ItemProperty -Path $winlogonReg -Name "DefaultPassword" -ErrorAction SilentlyContinue
  Set-ItemProperty -Path $winlogonReg -Name "AutoAdminLogon" -Value "0" -Type String
  Remove-ItemProperty -Path $winlogonReg -Name "AutoLogonCount" -ErrorAction SilentlyContinue

  $restorePl = $null
  if ($armedInfo -and $null -ne $armedInfo.previousPasswordLessValue) {
    $restorePl = [int]$armedInfo.previousPasswordLessValue
  } elseif ($meta -and $null -ne $meta.previousPasswordLessValue) {
    $restorePl = [int]$meta.previousPasswordLessValue
  }
  if ($null -ne $restorePl -and (Test-Path $passwordLessReg)) {
    Set-ItemProperty -Path $passwordLessReg -Name "DevicePasswordLessBuildVersion" -Value $restorePl -Type DWord
  }
  if ($armedInfo -and $armedInfo.syncPolicyModified -eq $true -and (Test-Path $winlogonPolicyReg)) {
    if ($armedInfo.previousSyncForegroundPolicyExisted -eq $true -and $null -ne $armedInfo.previousSyncForegroundPolicy) {
      Set-ItemProperty -Path $winlogonPolicyReg -Name "SyncForegroundPolicy" -Value ([int]$armedInfo.previousSyncForegroundPolicy) -Type DWord
    } else {
      Remove-ItemProperty -Path $winlogonPolicyReg -Name "SyncForegroundPolicy" -ErrorAction SilentlyContinue
    }
  }

  Remove-Item -LiteralPath $armedPath -Force -ErrorAction SilentlyContinue
  if (-not $PreserveLockFlag) {
    Remove-Item -LiteralPath $lockFlagPath -Force -ErrorAction SilentlyContinue
  }
  return $restorePl
}

switch ($Action) {
  "status" {
    Emit-Result (Get-AutoLogonStatus)
    exit 0
  }

  "set" {
    if (-not (Test-IsElevated)) {
      throw "Administrator privileges are required to store LSA Secrets."
    }
    if (-not $Username.Trim()) {
      throw "Username (or Microsoft Account email) is required."
    }
    if (-not $PasswordEnvVar) {
      throw "PasswordEnvVar is required so passwords are never passed on the command line."
    }
    $secretPwd = [Environment]::GetEnvironmentVariable($PasswordEnvVar, "Process")
    if ([string]::IsNullOrEmpty($secretPwd)) {
      throw "Password cannot be empty."
    }
    try {
      Ensure-LsaType
      $localUser = if ($LocalUsername.Trim()) { $LocalUsername.Trim() } else { ($Username.Trim() -split '\\')[-1] }
      $principalSource = "Unknown"
      try {
        $lu = Get-LocalUser -Name $localUser -ErrorAction SilentlyContinue
        if ($lu) { $principalSource = [string]$lu.PrincipalSource }
      } catch {}

      $verifyCode = $null
      if (-not $SkipVerify) {
        $verifyDomain = if ($Domain -eq "MicrosoftAccount") { "" } else { $Domain }
        $verifyCode = [NomsodLsaSecret]::VerifyCredentials($Username.Trim(), $verifyDomain, $secretPwd)
        if ($verifyCode -ne 0 -and $principalSource -eq "MicrosoftAccount") {
          $altCode = [NomsodLsaSecret]::VerifyCredentials($Username.Trim(), "MicrosoftAccount", $secretPwd)
          if ($altCode -eq 0) { $verifyCode = 0 }
        }
      }

      [NomsodLsaSecret]::SetSecret($vaultSecretName, $secretPwd)
      # Ensure Winlogon active auto-logon stays OFF after saving vault secret!
      [NomsodLsaSecret]::SetSecret($winlogonSecretName, $null)
      Remove-ItemProperty -Path $winlogonReg -Name "DefaultPassword" -ErrorAction SilentlyContinue
      Set-ItemProperty -Path $winlogonReg -Name "AutoAdminLogon" -Value "0" -Type String
      Remove-ItemProperty -Path $winlogonReg -Name "AutoLogonCount" -ErrorAction SilentlyContinue

      $pl = Get-ItemProperty -Path $passwordLessReg -ErrorAction SilentlyContinue
      $prevPl = if ($null -ne $pl -and $null -ne $pl.DevicePasswordLessBuildVersion) { [int]$pl.DevicePasswordLessBuildVersion } else { $null }

      Write-JsonAtomic $metaPath ([ordered]@{
        configured = $true
        username = $Username.Trim()
        domain = $Domain.Trim()
        localUsername = $localUser
        principalSource = $principalSource
        previousPasswordLessValue = $prevPl
        configuredAt = [DateTime]::UtcNow.ToString("o")
      })

      Emit-Result ([ordered]@{
        ok = $true
        action = "set"
        username = $Username.Trim()
        domain = $Domain.Trim()
        principalSource = $principalSource
        credentialVerified = if ($null -eq $verifyCode) { $null } else { $verifyCode -eq 0 }
        credentialVerifyWin32Error = $verifyCode
        winlogonAutoAdminLogon = "0"
      })
    } finally {
      [Environment]::SetEnvironmentVariable($PasswordEnvVar, $null, "Process")
      $secretPwd = $null
    }
    exit 0
  }

  { $_ -in @("arm", "arm_and_reboot") } {
    if (-not (Test-IsElevated)) {
      throw "Administrator or SYSTEM privileges are required to arm one-shot auto-logon."
    }
    $meta = Read-JsonOrNull $metaPath
    if (-not $meta -or $meta.configured -ne $true -or -not $meta.username) {
      throw "No auto-logon credential is configured. Run scripts\windows\setup-boot-mode.ps1 -ConfigureAutoLogon once from an elevated PowerShell on this computer."
    }
    Ensure-LsaType
    $vaultPwd = [NomsodLsaSecret]::GetSecret($vaultSecretName)
    if ([string]::IsNullOrEmpty($vaultPwd)) {
      throw "Windows LSA Secret vault entry ($vaultSecretName) is missing or empty. Re-run setup-boot-mode.ps1 -ConfigureAutoLogon."
    }

    try {
      $pl = Get-ItemProperty -Path $passwordLessReg -ErrorAction SilentlyContinue
      $prevPl = if ($null -ne $pl -and $null -ne $pl.DevicePasswordLessBuildVersion) { [int]$pl.DevicePasswordLessBuildVersion } else { $null }

      # On Windows 11 with MicrosoftAccount / Windows Hello passwordless enabled (=2),
      # Winlogon skips AutoAdminLogon unless DevicePasswordLessBuildVersion is temporarily 0.
      if ($null -ne $prevPl -and $prevPl -ne 0) {
        if (-not (Test-Path $passwordLessReg)) {
          New-Item -Path $passwordLessReg -Force | Out-Null
        }
        Set-ItemProperty -Path $passwordLessReg -Name "DevicePasswordLessBuildVersion" -Value 0 -Type DWord
      }

      # Remove any legacy plaintext DefaultPassword value before writing encrypted LSA secret.
      Remove-ItemProperty -Path $winlogonReg -Name "DefaultPassword" -ErrorAction SilentlyContinue
      [NomsodLsaSecret]::SetSecret($winlogonSecretName, $vaultPwd)

      $targetUser = [string]$meta.username
      $targetDomain = if ($null -ne $meta.domain) { [string]$meta.domain } else { "" }
      $isMsa = ([string]$meta.principalSource -eq "MicrosoftAccount") -or ($targetUser -match '@')
      if (-not $targetDomain -and $isMsa) {
        $targetDomain = "MicrosoftAccount"
      }

      # On Wi-Fi / USB-Wi-Fi machines using a Microsoft Account, Winlogon may try to
      # authenticate before Wi-Fi is up (Event 4625 SubStatus 0xC000023C). Temporarily
      # set SyncForegroundPolicy=1 so Windows waits for network before logon, then restore on disarm.
      $prevSyncPolicy = $null
      $syncPolicyExisted = $false
      if ($isMsa) {
        $pol = Get-ItemProperty -Path $winlogonPolicyReg -ErrorAction SilentlyContinue
        if ($null -ne $pol -and $null -ne $pol.SyncForegroundPolicy) {
          $syncPolicyExisted = $true
          $prevSyncPolicy = [int]$pol.SyncForegroundPolicy
        }
        if (-not (Test-Path $winlogonPolicyReg)) {
          New-Item -Path $winlogonPolicyReg -Force | Out-Null
        }
        Set-ItemProperty -Path $winlogonPolicyReg -Name "SyncForegroundPolicy" -Value 1 -Type DWord
      }

      Set-ItemProperty -Path $winlogonReg -Name "DefaultUserName" -Value $targetUser -Type String
      Set-ItemProperty -Path $winlogonReg -Name "DefaultDomainName" -Value $targetDomain -Type String
      Set-ItemProperty -Path $winlogonReg -Name "AutoAdminLogon" -Value "1" -Type String
      # Winlogon decrements AutoLogonCount and auto-clears AutoAdminLogon after 1 sign-in.
      Set-ItemProperty -Path $winlogonReg -Name "AutoLogonCount" -Value 1 -Type DWord

      if ($LockAfterLogon) {
        [IO.File]::WriteAllText($lockFlagPath, [DateTime]::UtcNow.ToString("o") + "`n", $utf8NoBom)
      } else {
        Remove-Item -LiteralPath $lockFlagPath -Force -ErrorAction SilentlyContinue
      }

      Write-JsonAtomic $armedPath ([ordered]@{
        armedAt = [DateTime]::UtcNow.ToString("o")
        armedAtUnixMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        armedBootId = (Get-SystemBootId)
        previousPasswordLessValue = $prevPl
        syncPolicyModified = $isMsa
        previousSyncForegroundPolicyExisted = $syncPolicyExisted
        previousSyncForegroundPolicy = $prevSyncPolicy
        lockAfterLogon = [bool]$LockAfterLogon
      })
    } finally {
      $vaultPwd = $null
    }

    $rebootScheduled = $false
    $delay = [Math]::Min([Math]::Max($RebootDelaySeconds, 2), 60)
    if ($Action -eq "arm_and_reboot") {
      & shutdown.exe /r /t $delay /f /c "Nomsod MCP one-shot auto-logon restart" | Out-Null
      if ($LASTEXITCODE -ne 0) {
        $exitCode = $LASTEXITCODE
        try {
          $null = Invoke-DisarmAutoLogonState
        } catch {}
        throw "shutdown.exe /r exited with code $exitCode; rolled back armed auto-logon state."
      }
      $rebootScheduled = $true
    }

    Emit-Result ([ordered]@{
      ok = $true
      action = $Action
      armed = $true
      autoLogonCount = 1
      username = [string]$meta.username
      lockAfterLogon = [bool]$LockAfterLogon
      rebootScheduled = $rebootScheduled
      rebootDelaySeconds = if ($rebootScheduled) { $delay } else { $null }
      note = "Winlogon will automatically disarm after this single logon (and NomsodMCP-BootAgent also auto-disarms upon Session > 0 logon or after 180s failsafe timeout)."
    })
    exit 0
  }

  "disarm" {
    if (-not (Test-IsElevated)) {
      throw "Administrator or SYSTEM privileges are required to disarm auto-logon."
    }
    $restorePl = Invoke-DisarmAutoLogonState -PreserveLockFlag:$KeepLockFlag

    Emit-Result ([ordered]@{
      ok = $true
      action = "disarm"
      armed = $false
      winlogonAutoAdminLogon = "0"
      restoredPasswordLessValue = $restorePl
    })
    exit 0
  }

  "clear" {
    if (-not (Test-IsElevated)) {
      throw "Administrator or SYSTEM privileges are required to clear stored LSA Secrets."
    }
    Ensure-LsaType
    $armedInfo = Read-JsonOrNull $armedPath
    $meta = Read-JsonOrNull $metaPath
    [NomsodLsaSecret]::SetSecret($winlogonSecretName, $null)
    [NomsodLsaSecret]::SetSecret($vaultSecretName, $null)
    Remove-ItemProperty -Path $winlogonReg -Name "DefaultPassword" -ErrorAction SilentlyContinue
    Set-ItemProperty -Path $winlogonReg -Name "AutoAdminLogon" -Value "0" -Type String
    Remove-ItemProperty -Path $winlogonReg -Name "AutoLogonCount" -ErrorAction SilentlyContinue

    $restorePl = $null
    if ($armedInfo -and $null -ne $armedInfo.previousPasswordLessValue) {
      $restorePl = [int]$armedInfo.previousPasswordLessValue
    } elseif ($meta -and $null -ne $meta.previousPasswordLessValue) {
      $restorePl = [int]$meta.previousPasswordLessValue
    }
    if ($null -ne $restorePl -and (Test-Path $passwordLessReg)) {
      Set-ItemProperty -Path $passwordLessReg -Name "DevicePasswordLessBuildVersion" -Value $restorePl -Type DWord
    }
    if ($armedInfo -and $armedInfo.syncPolicyModified -eq $true -and (Test-Path $winlogonPolicyReg)) {
      if ($armedInfo.previousSyncForegroundPolicyExisted -eq $true -and $null -ne $armedInfo.previousSyncForegroundPolicy) {
        Set-ItemProperty -Path $winlogonPolicyReg -Name "SyncForegroundPolicy" -Value ([int]$armedInfo.previousSyncForegroundPolicy) -Type DWord
      } else {
        Remove-ItemProperty -Path $winlogonPolicyReg -Name "SyncForegroundPolicy" -ErrorAction SilentlyContinue
      }
    }

    Remove-Item -LiteralPath $armedPath -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $metaPath -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $lockFlagPath -Force -ErrorAction SilentlyContinue

    Emit-Result ([ordered]@{
      ok = $true
      action = "clear"
      configured = $false
      armed = $false
    })
    exit 0
  }

  "reconnect_console" {
    if (-not (Test-IsElevated)) {
      throw "Administrator or SYSTEM privileges are required to reconnect a disconnected Windows session to console."
    }
    $wtsCode = @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class NomsodWtsSessionInfo {
  public int SessionId;
  public string WinStationName;
  public string UserName;
  public int State;
}
public static class NomsodWts {
  [StructLayout(LayoutKind.Sequential)]
  private struct WTS_SESSION_INFO {
    public int SessionId;
    public IntPtr pWinStationName;
    public int State;
  }
  [DllImport("wtsapi32.dll", SetLastError = true)]
  private static extern bool WTSEnumerateSessions(IntPtr hServer, int Reserved, int Version, out IntPtr ppSessionInfo, out int pCount);
  [DllImport("wtsapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern bool WTSQuerySessionInformation(IntPtr hServer, int sessionId, int wtsInfoClass, out IntPtr ppBuffer, out int pBytesReturned);
  [DllImport("wtsapi32.dll")]
  private static extern void WTSFreeMemory(IntPtr pMemory);

  public static NomsodWtsSessionInfo[] ListSessions() {
    var list = new List<NomsodWtsSessionInfo>();
    IntPtr ppSessionInfo;
    int count;
    if (!WTSEnumerateSessions(IntPtr.Zero, 0, 1, out ppSessionInfo, out count)) return list.ToArray();
    try {
      int dataSize = Marshal.SizeOf(typeof(WTS_SESSION_INFO));
      for (int i = 0; i < count; i++) {
        IntPtr current = new IntPtr(ppSessionInfo.ToInt64() + i * dataSize);
        WTS_SESSION_INFO si = (WTS_SESSION_INFO)Marshal.PtrToStructure(current, typeof(WTS_SESSION_INFO));
        if (si.SessionId <= 0) continue;
        string station = si.pWinStationName != IntPtr.Zero ? Marshal.PtrToStringAnsi(si.pWinStationName) : "";
        string user = "";
        IntPtr pUser;
        int bytes;
        if (WTSQuerySessionInformation(IntPtr.Zero, si.SessionId, 5, out pUser, out bytes) && pUser != IntPtr.Zero) {
          try { user = Marshal.PtrToStringUni(pUser) ?? ""; } finally { WTSFreeMemory(pUser); }
        }
        if (string.IsNullOrEmpty(user)) continue;
        list.Add(new NomsodWtsSessionInfo { SessionId = si.SessionId, WinStationName = station ?? "", UserName = user, State = si.State });
      }
    } finally {
      WTSFreeMemory(ppSessionInfo);
    }
    return list.ToArray();
  }
}
"@
    if (-not ("NomsodWts" -as [type])) {
      Add-Type -TypeDefinition $wtsCode | Out-Null
    }
    $sessions = @([NomsodWts]::ListSessions())
    # WTS_CONNECTSTATE_CLASS: 0=Active, 4=Disconnected
    $target = $sessions | Where-Object { $_.State -eq 4 } | Select-Object -First 1
    if (-not $target) {
      $target = $sessions | Where-Object { $_.WinStationName -like "RDP-*" -and $_.State -eq 0 } | Select-Object -First 1
    }
    if (-not $target) {
      $target = $sessions | Where-Object { $_.WinStationName -eq "Console" -and $_.State -eq 0 } | Select-Object -First 1
    }
    if (-not $target) {
      throw "No interactive or disconnected Windows user session found to reconnect."
    }
    if ($target.WinStationName -eq "Console" -and $target.State -eq 0) {
      Emit-Result ([ordered]@{
        ok = $true
        action = "reconnect_console"
        alreadyOnConsole = $true
        sessionId = $target.SessionId
        username = $target.UserName
        state = "Active"
      })
      exit 0
    }
    $prevEap = $ErrorActionPreference
    try {
      $ErrorActionPreference = "Continue"
      $out = (& tscon.exe $target.SessionId /dest:console 2>&1 | Out-String).Trim()
      $code = $LASTEXITCODE
    } finally {
      $ErrorActionPreference = $prevEap
    }
    if ($code -ne 0) {
      throw "tscon failed for session $($target.SessionId) (exit $code): $out"
    }
    Emit-Result ([ordered]@{
      ok = $true
      action = "reconnect_console"
      alreadyOnConsole = $false
      sessionId = $target.SessionId
      username = $target.UserName
      previousSessionName = if ($target.WinStationName) { $target.WinStationName } else { "disconnected" }
    })
    exit 0
  }
}
