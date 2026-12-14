# Restore Linux foundations after reboot

Use an installed systemd system service when a foundation needs to start before login and independently of LocalLink. Add the following entry to the existing services list in `locallink.services.yml`, replacing the example name with an installed unit.

```yaml
services:
  - name: Workspace Foundation
    group: linux
    runtime: systemd
    runtimeName: workspace-foundation.service
    startOnBoot: true
```

1. Check the unit with `systemctl cat workspace-foundation.service`. For a new unit, configure a dedicated unprivileged account, an absolute startup script and working directory, and an [Install] section with `WantedBy=multi-user.target`. Supply required LocalLink values through a protected, unit-specific EnvironmentFile. The system manager does not inherit LocalLink's process environment. Reload systemd after installing the unit.
2. Stop any previous supervisor for the same workload and remove its automatic startup before switching. Keep a single owner for each process.
3. Choose **Start** once in LocalLink. With startOnBoot enabled, Start and Up run `systemctl --system --no-ask-password enable --now workspace-foundation.service`, including when starting a dependency. Saving YAML alone changes nothing on the host. Without this flag, Start only starts the unit.
4. Check `systemctl is-enabled workspace-foundation.service` and `systemctl is-active workspace-foundation.service`. After a reboot, verify the same checks and inspect `journalctl -b -u workspace-foundation.service`.

Stop and Restart preserve boot settings. To opt out, remove startOnBoot and run `systemctl disable workspace-foundation.service` with appropriate privileges. Add `--now` to also stop it.

Use LocalLink dependsOn for interactive startup. Configure systemd Requires or Wants together with After for dependencies needed at boot. Only enabled units and their systemd dependencies participate in boot recovery. PM2 and Compose keep their own recovery mechanisms.

System units are shared across the host. Use workspace-specific names and trusted declarations. LocalLink never invokes sudo. If enablement requires administrator access, have an administrator enable the unit once and omit startOnBoot. Restrict the LocalLink account to necessary lifecycle operations. A missing system bus yields unknown status. In WSL the distribution must itself start before systemd can restore units.

## Desktop clients

For user units set `systemdScope: user` and run LocalLink as the same user with their systemd bus available. Use the actual enabled unit name. Graphical services can still need a desktop login. For socket activation, declare the .socket unit so an idle server remains available and visible.

Set both `launchHost` (a DNS hostname) and `launchClient` (HTTPS, Moonlight or RDP) to display a host in Launchpad. HTTPS uses the declared port. Native clients show a selectable hostname. These entries do not publish a proxy route.
