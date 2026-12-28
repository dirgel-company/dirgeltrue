# DirgelTrue Privacy Policy

[Русская версия](PRIVACY.ru.md). This is a translation of the Russian text.

For DirgelTrue 2.0: the VS Code extension and the server that a company installs on its own machine. Published by DirgelCompany.

## In short
- DirgelTrue does not send code, pieces of code, conversations with agents or passwords found in code to the server.
- The server belongs to your company. Nothing comes from it to us, the makers of DirgelTrue.
- Without consent no statistics are recorded. Recording can be paused.

## Who is responsible for what
The company that installed the server is responsible for the data on it: it decides what to turn on and how long to keep it. Employees direct questions about their data to that company. We are responsible only for what we receive ourselves (section "What we receive").

## What the extension reads on the computer
- Code and settings files in the open folder, the git action log and git's list of files. The check for errors and passwords runs on this same computer.
- The clipboard, sometimes: to tell a paste apart. Its contents are not saved and not sent.

## What stays on the employee's computer
- **Totals by file and hour:** the path, how the code appeared, how many characters. Kept for 90 days.
- **Line fingerprints,** to recognise lines later. A line cannot be read from its fingerprint, but someone who has both this folder and the exact text of a line can check that they match. Deleted if the file has not changed for 90 days.
- **History of findings,** up to 90 days: file path, kind, state, hours, line fingerprint, a random number, git branch, your account ID and the server address.
- **Queue of records not sent yet,** up to 30 days.
- **Delivery log and records the server did not accept:** file paths and times. Kept until they reach the size limit.
- **Your self-marks,** 90 days. They are saved even without consent, because you make them yourself.
- **Fingerprints of findings you hid:** until you bring them back.
- **Server sign-in data,** if you have signed in.

None of this contains the text of code or the passwords found.

**Agents.** If you connect an agent yourself, the extension adds an entry to its settings, and the agent reports its edits. The agent's name, the time, the full file path (including outside the project) and line fingerprints are kept for up to 7 days. For Claude Code commands only the start, the end and the folder are kept, for about 10 minutes.

## What is sent to the company's server
Only if a server address is set, the employee has signed in and given consent, and telemetry in VS Code is not turned off. After each hour ends, for each file:
- the path of the file inside the project, and for a file outside the project only its name;
- how the code appeared: typed, pasted, accepted from a suggestion, made by a programmatic edit or written by an agent, and the agent's name;
- how many characters, how many edits and the length of the largest fragment;
- the hour, without minutes;
- a random record number, so that it is not counted twice.

Every request carries the extension's version number. At sign-in the login and password are sent.

**Findings.** If the company has turned on receiving them (off by default), the following is sent: the kind of finding, the file path, whose line it is, the state (open, fixed or hidden by you), the hours and a random number. Findings you hid and findings in code written earlier are sent too. Neither the line itself nor the password found is sent.

## What else the company's server stores
- Accounts: login, name, and the password as a hash.
- The time records were received.
- Sign-ins to accounts: who and when.
- Counters of wrong passwords: login and IP address only as a hash.
- The company name and information about its key: number, expiry date, number of seats.
- Security log: actions on accounts, the login in plain text, the IP address as a hash, the name and version of the program the request came from (User-Agent; for a browser it also names the operating system).
- Server operation log: the employee's internal account ID, time and number of records accepted, extension version. It contains no logins or IP addresses.

## Who sees this
By default the team lead sees the list of employees and company-wide totals, with no breakdown by person.

The company can turn on data about each employee for the team lead: a page with totals and files, a report on time spent working in the editor and an event feed with names. Each is turned on separately. If the page is on, the employee sees the same data about themselves in the extension's summary. The time report and the event feed are visible only to the team lead. If receiving findings is on, the team lead also sees the number of findings of each kind. If both receiving findings and the employee page are on, the team lead sees the list of that person's findings: kind, file path, whose line it is, state and hours. The employee sees these findings in their own summary too.

Other employees do not see anyone else's data. Whoever administers the server itself can read the whole database. If the company has created a key for its own programs (B2B), it shows only overall numbers, without names.

## How long data is kept on the server
Unless the company changed the periods:
- records about code and findings: 90 days;
- security log: 365 days;
- sign-in records: no longer than about 60 days, counters of wrong passwords: about a day;
- server operation log: old entries are erased by size, not by age;
- daily database backups: the last 14, encrypted. What is deleted from the database stays in a backup until the backup itself is deleted. During an update one more copy is made; it is not encrypted and is deleted after a successful update. After a database restore or an update rollback, unencrypted copies may remain on the server until someone deletes them by hand.

When the company removes an employee, the account is disabled and the records about code and the findings are kept until the end of their period. The team lead can delete all of the employee's data with a separate request to the server; there is no button for this in the panel. The login stays in the security log for up to 365 days after that.

## What we receive
- **Key request:** you fill in the form on the website or write to us on Telegram. From the form we receive in Telegram the company name, email, which key, number of seats and your message. The website does not store requests. It keeps your IP address only in memory and counts it for ten minutes, to stop a flood of requests; the address is not sent to Telegram. If you write to us yourself, we see your Telegram name and what you wrote. We keep requests and correspondence for no longer than a year. We keep the company name, email or other contact, number of seats and key number while the key is valid and for one more year.
- **Website:** it runs Yandex Metrica with Session Replay (Webvisor), except on the page with the request form. Yandex receives the IP address, browser details, the page address and where you came from, sets cookies and records actions: mouse movements, clicks, scrolling, following links. We can see these reports and recordings. The website is hosted on Vercel, which also sees the visitor's IP address.
- **Downloading:** GitHub and the VS Code Marketplace see the IP address of whoever downloads. They show us statistics: visits, downloads, traffic sources. If you leave a review, a star or a message yourself, we see your name there.
- We receive nothing from the company's server or from the extension.

If the server is open at an address on the internet, its web server itself contacts a free certificate service (Let's Encrypt or ZeroSSL) and tells it the site address. Such addresses appear in public certificate registries.

## Your rights
To find out what is stored about you, correct or delete it: for the company's server, contact the company. About what we received, write to us. We answer within 30 days.

## Who we are
DirgelCompany. Contact: Telegram [@Dirgell](https://t.me/Dirgell), website [dirgel.vercel.app](https://dirgel.vercel.app).

If the policy changes, we will update this text and the date. Effective from 28 December 2026.
