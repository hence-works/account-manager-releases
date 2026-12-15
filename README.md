# Account Manager releases

Windows installers for [Account Manager](https://account-manager.hence.works), published by Hence Labs.

**[Download the latest version](https://github.com/hence-works/account-manager-releases/releases/latest)**: run `Account Manager Setup <version>.exe` on Windows 10 or 11 (64-bit).

- [Privacy Policy](https://account-manager.hence.works/privacy)
- [Terms of Service](https://account-manager.hence.works/terms)
- Contact: privacy@hence.works

## Proxy server

`proxy/` holds am-proxy, a proxy for Account Manager that runs on any Windows, Linux or macOS machine and is reachable from anywhere through a free Cloudflare quick tunnel. Install and start it with:

```sh
# Linux and macOS
curl -fsSL https://raw.githubusercontent.com/hence-works/account-manager-releases/main/proxy/install.sh | sh
```

```powershell
# Windows 10 or 11, in PowerShell
irm https://raw.githubusercontent.com/hence-works/account-manager-releases/main/proxy/install.ps1 | iex
```

It prints a `wss://…trycloudflare.com` address to paste into Account Manager as a proxy. `am-proxy help` lists its commands.

Apart from `proxy/`, this repository holds releases only; they are published automatically by the app's build.
