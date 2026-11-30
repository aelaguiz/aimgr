# Mac hard crashes on November 3, 2026

All three crashes ended in the same Apple wireless-driver recovery failure. Before the morning crash, macOS captured a kernel networking deadlock involving Android’s `adb` process that blocked the Wi-Fi driver and many applications. **A macOS networking lock bug is the strongest explanation for the morning crash. The noon and afternoon crashes reached the identical panic, but their initiating deadlocks or triggers are not captured.**

The evidence does not point to memory exhaustion as the immediate cause. It also does not establish that the wireless hardware is defective, or that `adb` itself contains the underlying bug.

Investigation date: November 3, 2026. All incident times are Central Standard Time, UTC−06:00. Machine: Amir-M5, model `Mac17,6`, 128 GB RAM, 18 CPUs. All three crashes occurred on macOS **26.5.2, build 25F84**, Darwin 25.5.0. After the third crash, Amir updated to **macOS 27.2, build 26B123**; the current boot began at 17:28:23.

## Logging is stopped; no recurrence was recorded through 20:44

Amir requested that the investigation logging stop on the evening of November 3. At that check, both the recorder and its wireless-log subprocess had already exited. Their recorded PIDs were absent, the recorder lock was unheld, and the log files were no longer growing. The investigation recorder has no automatic restart. Its saved recording occupies 13.14 MiB and has been preserved.

The recorder retained 718 process and memory snapshots from 17:45:32 through 20:44:47 CST, with a maximum sampling gap of 16.56 seconds. The Wi-Fi driver PID remained unchanged, no known failure-trigger messages or stack-capture triggers appeared, and adb was absent from every sample. The Mac was still on the 17:28:23 boot when checked around 20:45: over three hours without another restart after the update.

All 718 samples reported normal memory pressure. At the final sample, swap use was 0.25 MiB, compressed memory occupied 31.8 GiB of physical RAM, and the one-minute load average was 8.16 on the 18-CPU machine. Compressed memory had peaked at 38.64 GiB during the recording. This interval did not reproduce the earlier wireless failure; it is not yet proof that the update fixed it. [Recorded snapshots](</Users/aelaguiz/Library/Logs/macos-crash-investigation-2026-11-03/watch-20261103-174532/snapshots.jsonl>) · [Recorder events](</Users/aelaguiz/Library/Logs/macos-crash-investigation-2026-11-03/watch-20261103-174532/events.jsonl>)

## The stopped recorder preserved three hours of evidence

Recorder setup began at 17:44 CST after the macOS update; the retained recording runs from 17:45 to 20:44. The recorder used its own in-process timer, with no cron job, launchd service, or automatic restart after reboot. The saved recording is in [the watch directory](</Users/aelaguiz/Library/Logs/macos-crash-investigation-2026-11-03/watch-20261103-174532>), with its location also saved in [ACTIVE_WATCH.txt](</Users/aelaguiz/Library/Logs/macos-crash-investigation-2026-11-03/ACTIVE_WATCH.txt>). That pointer identifies the last recording; it does not mean a recorder is still running. The behavior while recording was:

- Selected wireless, kernel, and networking messages were recorded continuously.
- Every 15 seconds, it recorded adb processes, Wi-Fi driver processes, memory pressure, swap, CPU load, and the largest CPU and memory consumers. A short-lived process could start and exit between those samples.
- Every five seconds, it flushed and synced the logs. A crash could still lose the final records that had not reached storage.
- A known Wi-Fi failure message or a change in the Wi-Fi driver PID would request a one-second system stack capture, limited to one per five minutes and three per hour. No such trigger fired during this recording.

The capture command was tested successfully, and its saved data was decoded to verify that it includes `kernel_task`, the Centauri drivers, `airportd`, and `configd`. Replaying the noon and afternoon logs against the trigger logic detects their first captured warnings at 12:13:58 and 16:57:10, approximately three minutes before their respective panics. This provides an opportunity to capture the locks before a restart if the same symptoms recur. A fully frozen kernel may prevent a new capture from finishing; the preceding logs remain the fallback.

At setup, memory pressure was normal, swap use was zero, and no adb process was present. These are observations after the update, not proof that the fault is fixed. [Recorder source](</Users/aelaguiz/Library/Logs/macos-crash-investigation-2026-11-03/live-watch.py>) · [Capture verification](</Users/aelaguiz/Library/Logs/macos-crash-investigation-2026-11-03/watch-20261103-174411/stack-capture-verification.json>) · [Trigger replay verification](</Users/aelaguiz/Library/Logs/macos-crash-investigation-2026-11-03/watch-20261103-174411/trigger-replay-verification.json>)

## All three restarts came from the same 65-second timeout

The three panic reports contain this identical failure, including the same driver source line:

```text
"wait for termination failed (ret = 0xe00002d6) timeout 65s"
@AppleCentauriManager.cpp:1092
```

All three identify `kernel_task` as the panicked process and `com.apple.driver.AppleCentauriManager` as the driver in the backtrace. The reset reports record watchdog resets.

| Incident | Actual panic time | What happened before it | Report written after restart |
| --- | --- | --- | --- |
| Afternoon | 17:00:17 | Wi-Fi interfaces terminated, driver relaunch failed, and chip recovery timed out. | 17:01:16 |
| Noon | 12:17:08 | Wi-Fi requests timed out, its interfaces terminated, and driver relaunch failed. | 12:18:09 |
| Morning | 06:17:11 | `adb` and a kernel thread deadlocked; the Wi-Fi driver and applications became blocked. | 06:18:43 |

The actual panic times come from the `Calendar` epoch inside each panic. The filenames describe when macOS wrote the reports after restarting. [Morning panic](</Users/aelaguiz/Library/Logs/macos-crash-investigation-2026-11-03/panic-base+socd-2026-11-03-061843.000.panic>) · [Noon panic](</Users/aelaguiz/Library/Logs/macos-crash-investigation-2026-11-03/panic-base+socd-2026-11-03-121809.000.panic>)

## The morning freeze has a confirmed kernel-lock deadlock

The watchdog stackshot explicitly identifies this circular wait:

```text
adb PID 90690, thread 96312095 (0x5bd9b1f)
  waits to read kernel rwlock 0xfffffe000c2d0848,
  which kernel_task thread 1871 (0x74f) owns.

kernel_task thread 1871
  waits for kernel mutex 0x3f3af26c5bc6287,
  which adb thread 96312095 owns.

AppleCentauriAlpha Wi-Fi driver, thread 357480052
  waits to read the same rwlock, 0xfffffe000c2d0848.
```

This is direct lock-ownership evidence, not a guess based on which application was running. The Wi-Fi driver was waiting behind the deadlock. Its process was already marked suspended and terminated, with a thread still blocked in the kernel.

The `adb` thread was inside `close + 8` in `libsystem_kernel.dylib`. The competing kernel thread’s stack includes `proto_input`; the Wi-Fi driver’s stack includes `ifnet_get_local_ports_extended`. These place the lock contention in networking. The available symbols do not identify the exact descriptor `adb` was closing or the exact private kernel routines that acquired the locks in the wrong order.

The relevant kernel and library UUIDs match the installed binaries. Symbol resolution accounted for the kernel report’s `__TEXT_EXEC` base, rather than treating it as the Mach-O `__TEXT` base. The `close` symbol was independently resolved from the matching loaded system library.

| Time | Recorded event |
| --- | --- |
| 06:14:19–06:15:29 | ChatGPT and Wispr Flow hang reports independently identify the same `adb`/kernel deadlock. Their snapshots count 128–130 blocked tasks. |
| 06:16:00–06:16:06 | The watchdog spin report identifies 137 blocked tasks. The associated raw stackshot contains 2,102 processes. |
| 06:16:10 | `configd` receives a watchdog termination after its `IPMonitorQueue` misses check-ins for 60 seconds. |
| 06:17:11 | AppleCentauriManager panics because driver termination has not completed within 65 seconds. |

The best-supported failure chain is: kernel networking locks deadlock while `adb` closes a handle; networking and the Wi-Fi driver become stuck; applications hang; wireless recovery cannot finish; macOS panics. The lock cycle and blocked Wi-Fi thread are confirmed. The precise original race and the full recovery sequence are inferred from those observations.

ChatGPT, Wispr Flow, many Claude/Codex sessions, and Tailscale appear among the blocked processes. Their presence in that list identifies affected processes, not independent causes of the crash. [Watchdog spin report](</Users/aelaguiz/Library/Logs/macos-crash-investigation-2026-11-03/configd_2026-11-03-061621_Amir-M5.userspace_watchdog_timeout.spin>) · [Raw lock-ownership stackshot](</Users/aelaguiz/Library/Logs/macos-crash-investigation-2026-11-03/configd-2026-11-03-061610.ips>) · [Application hang evidence](</Users/aelaguiz/Library/Logs/macos-crash-investigation-2026-11-03/application-hang-excerpts.txt>)

## The noon logs show Wi-Fi recovery failing before the restart

The second incident has a clear wireless failure sequence:

| Time | Recorded event |
| --- | --- |
| 12:13:58–12:13:59 | Wi-Fi power-state queries time out after about four seconds. |
| 12:14:01 | `airportd` receives service-termination notifications for wireless interfaces, including `en0`. |
| 12:16:00.991 | `centaurid` records fatal `Centauri-DextLaunchTimeout-WiFi`. |
| 12:16:01.038 | macOS requests a wireless-chip reset. |
| 12:17:08 | AppleCentauriManager hits the same 65-second termination timeout as the morning incident. |

The firmware reports name the host’s Wi-Fi driver-launch timeout as their reason. The control firmware reports a forced trap, and Bluetooth reports a host-requested abort. Those dumps were requested during recovery; they do not by themselves prove that a spontaneous firmware crash or bad chip started the incident. [Network event log](</Users/aelaguiz/Library/Logs/macos-crash-investigation-2026-11-03/noon-network-events.log>) · [Control firmware report](</Users/aelaguiz/Library/Logs/macos-crash-investigation-2026-11-03/CentauriFirmwareEvent-2026-11-03-121601.ips>) · [Bluetooth firmware report](</Users/aelaguiz/Library/Logs/macos-crash-investigation-2026-11-03/CentauriFirmwareEvent-2026-11-03-121601.000.ips>)

All three panic files report an incomplete stackshot. The morning incident has separate application and watchdog snapshots that recover the missing lock evidence. No equivalent noon snapshot was found in the inspected system and user DiagnosticReports directories, including Retired. Consequently, the evidence does not establish that `adb` triggered all three crashes.

## The third crash repeated the same recovery failure at 17:00

| Time | Recorded event |
| --- | --- |
| 16:57:10.248 | `airportd` receives termination notifications for `en0`, `ap1`, and `awdl0`. |
| 16:58:10.359 | `configd` reports a DNS client timeout after 60 seconds. |
| 16:59:10.146 | `centaurid` records fatal `Centauri-DextLaunchTimeout-WiFi`. |
| 16:59:10.190 | macOS requests a wireless-chip reset. |
| 17:00:17 | AppleCentauriManager panics at the same source line with the same 65-second timeout. |

The third panic has the same kernel UUID and AppleCentauriManager driver UUID as the first two. No separate watchdog stackshot was found for this incident. [Third panic](</Users/aelaguiz/Library/Logs/macos-crash-investigation-2026-11-03/panic-base+socd-2026-11-03-170116.000.panic>) · [Third network event log](</Users/aelaguiz/Library/Logs/macos-crash-investigation-2026-11-03/third-network-query.log>)

Whether adb was running before this crash is unknown. The performance monitor retained no afternoon process samples between the second and third crashes. Its empty adb results for that interval do not prove adb was absent. It does record adb PID 12451 during the morning, last seen at 12:15:09, before the noon crash. No adb was running when checked after the third reboot.

## Memory exhaustion does not explain these panic signatures

| At the panic | Morning | Noon | Afternoon |
| --- | --- | --- | --- |
| Compressed-page limit used | 18%, reported OK | 7%, reported OK | 7%, reported OK |
| Compressor-segment limit used | 40%, reported OK | 15%, reported OK | 15%, reported OK |
| Swap files | 9, with swap space reported OK | 0, with swap space reported OK | 0, with swap space reported OK |

These percentages are of the kernel’s compressor limits, not percentages of total RAM. The morning boot had accumulated substantial memory use and swapping, but the captured fatal condition is a lock deadlock followed by driver recovery failure. The second and third crashes reproduce the panic with no swap files.

The `JetsamEvent` written at 06:18:45 occurred after the first reboot. It records `modelmanagerd` exceeding a per-process limit, with roughly 119 GiB of free pages in that new boot. It is not evidence that the preceding crash exhausted system memory. [Post-reboot Jetsam report](</Users/aelaguiz/Library/Logs/macos-crash-investigation-2026-11-03/JetsamEvent-2026-11-03-061845.ips>)

None of the three incidents immediately followed a system wake. The last wakes were 17:03:54 on November 2, 09:55:39 on November 3, and 14:30:32 on November 3, respectively.

## Other users report similar network freezes, but no exact public match was found

Searches covered the exact panic text, `AppleCentauriManager.cpp:1092`, `Centauri-DextLaunchTimeout-WiFi`, `adb` kernel deadlocks, and macOS networking watchdog failures. No indexed firsthand report matching this exact Centauri termination timeout was found. The strongest related sources are these:

### An OrbStack report contains a closely similar kernel-lock cycle

A July 7, 2026 report describes a macOS 26.5.1 host panic on an M1 Mac. Its published stackshot shows an OrbStack Helper thread owning a mutex while waiting for a kernel rwlock, with a kernel thread owning that rwlock while waiting for the helper’s mutex. Networking configuration then stops responding and a watchdog restarts the host.

The similarity is the circular lock ownership in the host networking path. The application, hardware, and final watchdog panic differ from this Mac’s. This is a firsthand report with explicit lock evidence, not confirmation from Apple that the two incidents share the same defect. [OrbStack kernel networking deadlock, issue 2585](https://github.com/orbstack/orbstack/issues/2585)

### Users describe freezes when apps close network connections

A discussion begun November 14, 2025 describes network loss, unresponsive applications, and `configd` watchdog failures. Later commenters report failures when quitting Chrome or Termius, and one describes recurrence after a clean installation and migration to an M5 Max. That commenter initially blamed Thunderbolt networking, then explicitly withdrew the proposed Thunderbolt-bridge fix after further crashes.

These firsthand observations are consistent with a connection-teardown trigger, which makes them relevant to the captured `adb close()` stack. The thread contains conflicting workaround claims and no matching Centauri panic or verified universal fix. [Network disconnection followed by a configd crash](https://www.reddit.com/r/MacOS/comments/1owz4vz/after_network_disconnection_a_restart_occurs_then/)

### Apple has acknowledged a different M5 networking panic

In an April–May 2026 developer discussion, Apple DTS confirmed networking bugs tracked as `r.172793638` and `r.175416771`. Reports concerned double-free and memory-tag faults with network content filters. Apple described a problem handling blocked packets returned to the kernel, an incomplete beta fix, and subsequent fixes in macOS 26.5. Some users reported further panics and were asked to file separate bugs. [Apple Developer Forums: kernel panics on M5 devices with network extensions](https://developer.apple.com/forums/thread/821372)

Apple’s release notes also identify an M5 shutdown fix involving certain content-filtering extensions in **26.5.1**. This Mac was already running **26.5.2** when the crashes occurred. Its termination-timeout signature is different, so those announcements do not establish that today’s problem is that known, already-fixed issue. The same release page lists newer Tahoe updates through 26.7.2, but does not identify this exact timeout as fixed. [Apple’s macOS Tahoe update notes](https://support.apple.com/en-us/122868)

### Google changed the Mac adb USB backend after the installed version

The SDK copy inspected before the OS update reported `adb 37.0.0-14910828`. Google’s July 2026 **37.0.1** release disables `libusb` by default on macOS and returns to the legacy USB backend. The morning `adb` snapshot contains libusb hotplug threads.

That provides a concrete maintenance candidate, but Google’s notes do not claim to fix this kernel networking deadlock. The captured circular wait is in networking, so the presence of libusb threads is insufficient to blame USB. The failed process’s executable images were not fully captured; the inspected version is not proof of that process’s exact binary version. [Google SDK Platform-Tools release notes](https://developer.android.com/tools/releases/platform-tools)

### Tailscale and Codex have public panic reports with different signatures

Tailscale issue 18953 describes a `dlil_if_ref` reference-count panic on an M4 Pro using the Homebrew daemon. The pre-update inspection found Tailscale’s enabled network extension, version 1.96.2. Tailscale is a blocked participant in the morning snapshot, not an identified owner in the deadlock cycle. Its public issue does not establish causation here. [Tailscale networking panic, issue 18953](https://github.com/tailscale/tailscale/issues/18953)

Codex issue 38760 describes hundreds of Computer Use helpers exhausting LaunchServices and causing a WindowServer watchdog panic. The morning stackshot here shows five `launchservicesd` threads, versus the reported 512-thread limit in that incident, and no process named `SkyComputerUseService`. The captured deadlock and final panic differ. [Codex Computer Use helper accumulation, issue 38760](https://github.com/openai/codex/issues/38760)

## The next test is whether the crashes recur after the OS update

1. **Run Android device work and its adb server on another machine for a normal work period.** This tests the only non-Apple process directly identified in the confirmed deadlock. A recurrence with no local adb activity would show that avoiding adb is insufficient. A quiet interval would support the workaround without proving the defect fixed.
2. **Watch the new macOS installation during normal use.** The Mac now runs 27.2, build 26B123. No verified fix for this exact panic has been identified in the research. SDK Platform-Tools was 37.0.0 before the OS update; Google documents a Mac USB-backend change in 37.0.1, but not a fix for this networking deadlock.
3. **Use the preserved evidence for an Apple bug report.** The useful attachments are all three panic files, the morning raw watchdog stackshot and spin report, and the noon wireless log and firmware reports. Apple needs the exact lock cycle and private kernel symbols to identify the offending acquisition order. If another freeze occurs, a contemporaneous system stackshot would establish whether the same locks and process are involved.

A Wi-Fi-versus-Ethernet test is a secondary option. Turning off Wi-Fi may avoid the final Centauri recovery path while leaving a generic networking deadlock possible. The current evidence does not justify treating that as a proven fix or replacing the Mac’s hardware.

The diagnostic work has not changed network settings or stopped applications. When asked to stop adb, two checks five seconds apart found no adb processes or TCP 5037 listener, so nothing was killed. That check did not prevent adb from restarting later. Amir subsequently updated macOS.

## Evidence and remaining uncertainty

The original core reports were copied into [the local evidence directory](</Users/aelaguiz/Library/Logs/macos-crash-investigation-2026-11-03>) so ordinary diagnostic-report rotation will not remove them. It contains all three panics and reset reports, the morning raw watchdog report and spin, both noon firmware reports, the post-reboot Jetsam report, selected application-hang excerpts, and filtered network event logs. The original application hang files remain under `/Library/Logs/DiagnosticReports`.

Read-only inspection included system and user DiagnosticReports, reboot history, OS and hardware identifiers, system extensions, the SDK adb version, unified logs around all three incidents, and symbol resolution against the matching system binaries. Unified-log exports were filtered again by their displayed timestamps because one query returned records outside its requested interval. The incident times in this document use the report contents and retained event timestamps.

The evidence establishes the morning kernel-lock deadlock and all three final wireless recovery panics. It does not establish the exact Apple source-level defect, the descriptor adb closed, a reproducible trigger, the noon or afternoon lock owners, or a verified fix. No crash reproduction was attempted on the working laptop.
