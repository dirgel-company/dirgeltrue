# DirgelTrue

[Русская версия](README.ru.md)

DirgelTrue shows a team how code appears: typed by hand, pasted, accepted from a suggestion or written by an agent. It is a signal for code review, not an assessment of a person.

It has two parts: a VS Code extension and a server that your company installs on its own machine. The data stays on your company's server, DirgelTrue does not receive it.

Website: [dirgel.vercel.app](https://dirgel.vercel.app). To get a key for your company, fill in the [key request form](https://dirgel.vercel.app/work/dirgeltrue/key).

**Languages.** The extension follows the VS Code language: Russian in a Russian VS Code, English otherwise. In server 2.0.1, the current release, the web panel, the installer messages and the detailed instructions are in Russian. English web pages and an English installation guide come with the next server release; installer messages stay in Russian for now.

## Install the extension

[DirgelTrue in the VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=dirgel.dirgeltrue), for Windows x64 and Linux x64. Connecting agents (Claude Code, Codex, Cline, Copilot) works only on Windows for now. Without a server the extension works on one computer and sends nothing.

## Install the server

You need Linux (x86_64), Docker 26 or newer with the Compose plugin, and free ports 80 and 443.

If Docker is not installed yet, follow the [Docker instructions](https://docs.docker.com/engine/install/). To try it on Ubuntu, two commands are enough:

```bash
sudo apt install -y curl
curl -fsSL https://get.docker.com | sudo sh
```

Then the server itself:

```bash
cd ~
curl -fLO https://github.com/dirgel-company/dirgeltrue/releases/latest/download/get.sh
sudo sh get.sh dt.example.com
```

Replace `dt.example.com` with your own address. **No domain of your own?** Use the IP address of this computer in your network, for example `sudo sh get.sh 192.168.1.50`. To find it, run `hostname -I` and take the first number. Reserve this address for the computer in your router settings: if it changes, the server will no longer open at the old one.

`get.sh` downloads the ready-made build and checks our signature. It will not install a modified or someone else's build. At the end the installer shows the backup key (store it separately, it is shown only once) and the command that creates your company. DirgelTrue issues the company key. Detailed instructions come with the build, in the `dirgeltrue-server` folder.

To create the company, run this in the `dirgeltrue-server` folder, replacing the company name, login and key (the command printed by the installer has Russian placeholders):

`sudo docker compose exec dirgeltrue-server node dist/cli/setup-company.js --db /app/data/dirgeltrue.db --company "Company name" --admin login --license-key KEY`

## Certificate: so that the browser and VS Code trust the server

For an IP address or an internal name the server makes its own certificate. Until it is installed on a computer, the browser shows a warning and the extension does not connect. The file `dirgeltrue-root.crt` is in the server folder. Give it to employees in a trusted way, not as a link in a chat or email.

On the Ubuntu server itself:

```bash
sudo cp ~/dirgeltrue-server/dirgeltrue-root.crt ~/
sudo chmod 644 ~/dirgeltrue-root.crt
sudo cp ~/dirgeltrue-root.crt /usr/local/share/ca-certificates/ && sudo update-ca-certificates
```

- **Windows:** `certutil -user -addstore Root dirgeltrue-root.crt`, answer "Yes" to the system prompt.
- **Ubuntu on an employee's computer:** the last of the commands above.
- **Firefox** keeps its own list. Open Settings, search for "certificates", choose "View Certificates", "Authorities", "Import".

Then close the browser and VS Code completely and open them again. With a certificate from a public authority (your own domain that is reachable from the internet) you do not need this section.

## Connect your team

1. The team lead opens `https://your-address/login.html`, signs in and adds employees.
2. Each employee installs the DirgelTrue extension and puts `https://your-address` into the `dirgeltrue.serverUrl` field in VS Code settings.
3. The employee clicks the DirgelTrue icon on the left, signs in and gives consent.

Totals for an hour reach the team lead after the hour ends, with a delay of up to 15 minutes more.

## Update and check

- Update: `sudo sh get.sh` in the same place as the first time.
- Check the protection: `sudo sh check.sh` in the server folder. The command only reads.
- Backups and restoring: [server/docs/BACKUP.md](server/docs/BACKUP.md) (in Russian).

Do not run `install.sh` or `docker-compose.yml` straight from this repository: they will not work without the ready-made build. They are here so that you can read them before installing.

## What is open here

The source is partly published for reading: the commands you run on your side, the server protection, the employee consent and the preparation of data before sending.

| Question | Where to look |
|---|---|
| What the installation does and where it connects | [get.sh](server/get.sh), [install.sh](server/install.sh) |
| What happens during an update and a restore | [update.sh](server/update.sh), [update-data.sh](server/scripts/update-data.sh), [restore.sh](server/restore.sh) |
| What is closed off from the network | [docker-compose.yml](server/docker-compose.yml), [Caddyfile](server/Caddyfile) |
| How database backups are encrypted | [sealed-backup.ts](server/src/core/sealed-backup.ts). The format is described at the top of the file: with the key you can open your backup with your own program too |
| Where the server keys come from | [server-secrets.ts](server/src/core/server-secrets.ts) |
| Why the server refuses connections without https | [require-https.ts](server/src/core/require-https.ts) |
| When old data is deleted | [retention.ts](server/src/core/retention.ts) |
| What an employee consents to | [consent.ts](extension/src/consent.ts) |
| How hourly totals are prepared and when they are sent | [outbox.ts](extension/src/outbox.ts), [delivery.ts](extension/src/delivery.ts) |
| How hourly totals are stored on the employee's computer | [hourlyStore.ts](extension/src/hourlyStore.ts) |
| How the user name is removed from a path | [paths.ts](extension/src/paths.ts) |
| What is taken from agents and what changes in their settings | [agentSignals.ts](extension/src/agentSignals.ts), [agentSetup.ts](extension/src/agentSetup.ts) |

Everything else is closed: the server itself, the database, sign-in, pages and reports, company key checks, and in the extension the network requests, the sending of findings, the code check rules and how the source of a line is determined (except the part about agents).

If a server file refers to README, it means the instructions inside the ready-made build.

**What these files do not prove.** You cannot build the program from them: part of the code is closed. They also do not show that the ready-made build was made from exactly these files, or that the extension sends nothing else: you can check that only by watching its network requests. The build signature only confirms that we released it and that nobody changed it on the way.

## What is sent to your company's server

Nothing is recorded until the employee consents. After consent and sign-in, totals for each hour are sent:

- the path of the file inside the project, and for a file outside the project only its name;
- the way the text appeared: typed, pasted, accepted from a suggestion, programmatic edit, written by an agent (with the agent's name);
- how many characters, how many edits and the length of the largest fragment;
- the start of the hour, without minutes and seconds;
- a random record number.

If the administrator has turned on the intake of code check findings, they are sent too: the kind of finding, the file path, whose line it is, the status, the hours and a random number. This is off by default.

The extension also sends the login and password at sign-in, its version and service requests: session renewal, settings, your own summary. If telemetry is turned off in VS Code, statistics are not sent to the server. The code itself, file contents and conversations with agents are not sent.

The server records the time of receipt itself and keeps a security log: sign-ins, IP address in a hidden form, type of program. By default statistics are kept for 90 days and the security log for 365 days. The administrator can change these periods.

## What the team lead sees

The list of employees and, by default, only company-wide totals from the statistics. The administrator can turn on data for each person: the developer page, the report on time spent working in the editor and the event feed with names. All of this is off at first, and the consent window warns about it. Turn it on only after notifying employees and having a lawyer check it.

## What stays on the employee's computer

- hourly totals, the sending queue and the delivery log;
- where each line came from: a fingerprint of the line and its source, without the text;
- if agents are connected, their messages about edits: agent name, time, full file path and line fingerprints, without code or conversations. For Claude Code terminal commands, the time and folder are kept for a short while, without the command itself;
- information about code check findings, without code or passwords. If the server has answered that it does not accept findings, new ones are not recorded.

To tell a paste apart, the extension sometimes reads the clipboard but does not save it. The full list with retention periods: [privacy policy](PRIVACY.md) (in Russian). Employee consent: [consent.ts](extension/src/consent.ts).

## Found a problem?

- A vulnerability: do not write about it publicly, the procedure is in [SECURITY.md](SECURITY.md) (in Russian).
- An ordinary bug or a question: create an Issue. Do not attach passwords, keys or the `.env` file.
- We do not accept other people's code changes (pull requests) yet.

## License

[Elastic License 2.0](LICENSE), copyright DirgelCompany. You may use, read, modify and share it. You may not offer DirgelTrue to others as a hosted or managed service, get around the key check or remove rights notices. This is a summary; the license text is what applies.

Third-party programs inside the build keep their own licenses: `THIRD_PARTY_NOTICES.txt` in the server folder, common texts in [server/licenses](server/licenses). Sources of programs under GPL, LGPL and MPL are published next to each build.
