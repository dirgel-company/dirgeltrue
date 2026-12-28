/**
 * Согласие на сбор статистики, пауза записи и индикатор в строке состояния.
 *
 *  - при первом запуске показывается модальное окно с перечнем того, что записывается
 *    и отправляется; до согласия события не записываются и не отправляются;
 *  - решение хранится по учётной записи: для вошедшего разработчика — в
 *    CONSENT_BY_ACCOUNT_KEY под ключом «адрес сервера|developerId», без входа — «локальное»
 *    согласие в CONSENT_KEY (запись статистики только на этом компьютере). Вошёл разработчик,
 *    который ещё не решал, — окно согласия показывается снова, а до ответа ничего не пишется;
 *  - согласие прежних версий (одно на профиль VS Code) остаётся локальным. В учётную запись
 *    оно не переносится: сессии прежних версий не привязаны к адресу сервера и после
 *    обновления всё равно требуют нового входа, при котором согласие спрашивается;
 *  - решение можно изменить командой «DirgelTrue: Согласие на сбор статистики»;
 *  - «DirgelTrue: Пауза/Возобновить запись» (и клик по индикатору) приостанавливает запись:
 *    события во время паузы не записываются и не засчитываются; состояние паузы
 *    сохраняется между перезапусками;
 *  - два текста окна: «локальный» (адрес сервера не задан и входа нет: ничего не передаётся по сети)
 *    и «серверный» (адрес задан или есть вход: события уходят на сервер компании);
 *  - настройка телеметрии VS Code (env.isTelemetryEnabled) учитывается в extension.ts: при false
 *    запись на этом компьютере идёт, а отправка на сервер приостановлена (см. README).
 */
import * as vscode from 'vscode';
import { L } from './i18n';

export const CONSENT_KEY = 'dirgelTrue.consent';
export const CONSENT_BY_ACCOUNT_KEY = 'dirgelTrue.consentByAccount';
export const PAUSE_KEY = 'dirgelTrue.recordingPaused';
// 2: текст дополнен — время получения, хеш IP и User-Agent в журнале безопасности сервера,
// сроки хранения. Решения версии 1 считаются непринятыми: окно согласия показывается снова.
// 3: добавлено, что тимлид компании видит статистику по каждому разработчику, а сам разработчик
// раз в неделю получает сводку о себе в расширении. Решения версии 2 считаются непринятыми.
// 4: тексты приведены к часовым итогам (файл × час × тип), сроку 90 дней и новым типам правок;
// уточнено, что видит тимлид. Решения версии 3 считаются непринятыми.
// 5: добавлена память строк — отпечатки строк и источник каждой строки на этом компьютере.
// Решения версии 4 считаются непринятыми.
// 6: добавлена проверка кода на этом компьютере. Решения версии 5 считаются непринятыми.
// 7: добавлены сообщения агентов о своих правках. Решения версии 6 считаются непринятыми.
// 8: на сервер компании уходят и объёмы, записанные подключёнными агентами. Решения версии 7 считаются непринятыми.
// 9: Claude Code сообщает и о командах в терминале: начало, конец и папка. Решения версии 8 считаются непринятыми.
// 10: тимлид может видеть замечания проверки кода. Решения версии 9 считаются непринятыми.
export const CONSENT_VERSION = 10;

export const CONSENT_ACCEPT = L('Согласен', 'Agree');
export const CONSENT_DECLINE = L('Не согласен', 'Do not agree');
export const TOGGLE_PAUSE_COMMAND = 'dirgeltrue.togglePause';
export const SHOW_CONSENT_COMMAND = 'dirgeltrue.showConsent';

export const CONSENT_TITLE = L('DirgelTrue: согласие на сбор статистики набора кода', 'DirgelTrue: consent to collecting code typing statistics');
/** Какой текст показать: local — ничего не передаётся по сети; server — события уходят на сервер компании. */
export type ConsentMode = 'local' | 'server';

const CONSENT_INTRO = L('Расширение отмечает, как появился код в редакторе: набран вручную, вставлен, принят из inline-подсказки, внесён программной правкой или изменён вне редактора.', 'The extension notes how code appeared in the editor: typed by hand, pasted, accepted from an inline suggestion, made by a programmatic edit or changed outside the editor.');

/** Что расширение помнит на этом компьютере. Для сервера отличается только конец: объёмы по агентам уходят туда. */
const consentLines = (mode: ConsentMode): string[] => [
    L('Для файлов с кодом в рабочей папке расширение также помнит, откуда взялась каждая строка: набрана, вставлена, принята из подсказки,', 'For code files in the workspace folder the extension also remembers where each line came from: typed, pasted, accepted from a suggestion,'),
    L('внесена программной правкой, изменена вне редактора или пришла из git. Для этого оно читает эти файлы, журнал действий git', 'made by a programmatic edit, changed outside the editor or came from git. For this it reads these files, the git action log'),
    L('и список файлов git (имена, размер, время изменения и добавления в git)', 'and git’s list of files (names, size, time of change and of adding to git)'),
    L('и хранит путь файла, отпечаток каждой строки (число со случайной добавкой: текста в нём нет, но тот, у кого есть доступ к этому компьютеру, может подобрать короткую строку), длину её частей', 'and stores the file path, a fingerprint of each line (a number with a random salt: it contains no text, but someone with access to this computer could guess a short line), the lengths of its parts'),
    L('и отпечатки удалённых строк. Всё это остаётся только на этом компьютере, никуда не передаётся и удаляется,', 'and fingerprints of deleted lines. All of this stays only on this computer, is not sent anywhere and is deleted'),
    L('если файл не менялся 90 дней.', 'if the file has not changed for 90 days.'),
    '',
    L('Сохранённые файлы с кодом и настройками в рабочей папке расширение проверяет на ошибки и забытые пароли. Проверка идёт на этом компьютере:', 'The extension checks saved code and settings files in the workspace folder for mistakes and forgotten passwords. The check runs on this computer:'),
    ...(mode === 'local' ? [L('сами файлы, замечания и найденные пароли не записываются и никуда не передаются.', 'the files, findings and passwords found are not recorded and are not sent anywhere.')]
        : [L('сами файлы, найденные пароли, номера строк и тексты замечаний не записываются и никуда не передаются.', 'the files, passwords found, line numbers and finding texts are not recorded and are not sent anywhere.')]),
    L('Если вы отметите замечание как «не ошибка», сохраняется отпечаток этой строки (число со случайной добавкой).', 'If you mark a finding as “not an error”, a fingerprint of that line is saved (a number with a random salt).'),
    L('Текст с просьбой исправить замечание (путь файла, номера строк, имена из кода, но не сам код и не пароли) попадает в буфер обмена', 'A request to fix a finding (file path, line numbers, names from the code, but not the code itself and not passwords) goes to the clipboard'),
    L('или в поле ввода Claude Code, только если вы сами нажмёте кнопку.', 'or into the Claude Code input field only if you press the button yourself.'),
    ...(mode === 'local' ? [] : [
        '',
        L('ТИМЛИД МОЖЕТ ВИДЕТЬ ЗАМЕЧАНИЯ. Если администратор сервера включил их приём, на сервер компании о каждом замечании, которое после конца', 'YOUR TEAM LEAD CAN SEE FINDINGS. If the server administrator has turned on receiving them, then for every finding that is still in the saved file'),
        L('часа всё ещё есть в сохранённом файле, уходят: вид замечания, путь файла, чья это строка (набрана, агент или подсказка, другое),', 'after the hour ends, the company server receives: the kind of finding, the file path, whose line it is (typed, agent or suggestion, other),'),
        L('состояние (открыто, исправлено, скрыто вами как «не ошибка»), часы, когда оно найдено и изменилось, и случайный номер. Скрытое вами тоже видно — как скрытое.', 'its state (open, fixed, hidden by you as “not an error”), the hours when it was found and changed, and a random number. What you hid is visible too — as hidden.'),
        L('Замечания в строках, происхождение которых неизвестно, и в файлах настроек не передаются.', 'Findings in lines of unknown origin and in settings files are not sent.'),
        L('Передаются и замечания в коде, написанном раньше: до входа, при выключенной телеметрии или пока сервер их не принимал.', 'Findings in code written earlier are sent too: before sign-in, while telemetry was off or while the server was not accepting them.'),
        L('Чтобы помнить замечания между запусками, на этом компьютере хранятся путь файла, вид замечания, чья строка, состояние, часы, ветка git,', 'To remember findings between launches, this computer stores the file path, the kind of finding, whose line, the state, the hours, the git branch,'),
        L('отпечаток строк, случайный номер, ваш идентификатор и адрес сервера — до 90 дней с того дня, когда замечание видели в последний раз.', 'a fingerprint of the lines, a random number, your identifier and the server address — up to 90 days from the day the finding was last seen.')
    ]),
    '',
    L('Если вы сами подключите агента (Claude Code, Codex, Cline или Copilot) командой «DirgelTrue: Подключить или отключить агентов»,', 'If you yourself connect an agent (Claude Code, Codex, Cline or Copilot) with the command “DirgelTrue: Connect or Disconnect Agents”,'),
    L('он будет сообщать расширению о каждой своей правке. На этом компьютере остаются название агента, время, полный путь файла, отпечатки', 'it will tell the extension about each of its edits. This computer keeps the agent’s name, the time, the full file path, fingerprints'),
    L('новых и соседних с ними строк и их место в файле, в том числе для файлов вне рабочей папки. Сообщения о файлах открытой папки удаляются вскоре после обработки, остальные — через 7 дней.', 'of the new and neighbouring lines and their position in the file, including for files outside the workspace folder. Messages about files of the open folder are deleted soon after processing, the rest after 7 days.'),
    L('Код и переписка с агентом из них не сохраняются. В памяти строк остаётся название агента.', 'Code and conversations with the agent are not saved from them. Line memory keeps the agent’s name.'),
    L('Claude Code сообщает и о каждой своей команде в терминале: остаются время её начала и конца и папка, в которой она шла (примерно на 10 минут, пока VS Code запущен).', 'Claude Code also reports each of its terminal commands: the time it started and ended and the folder it ran in are kept (for about 10 minutes, while VS Code is running).'),
    L('Сама команда и её вывод не сохраняются. Код, который изменился на диске за это время или за несколько секунд до начала команды, подписывается именем агента.', 'The command itself and its output are not saved. Code that changed on disk during that time, or a few seconds before the command started, is labeled with the agent’s name.'),
    L('Чтобы не приписать агенту файл, который сохранили вы, несколько минут хранятся время сохранения и отпечаток пути файла.', 'So that a file you saved is not attributed to the agent, the save time and a fingerprint of the file path are kept for a few minutes.'),
    mode === 'local' ? L('Никуда с этого компьютера это не передаётся.', 'None of this is sent anywhere from this computer.')
        : L('Из сообщений агентов на сервер компании уходят только название агента, путь файла, час, число правок и сколько символов агент записал.', 'From agent messages, the company server receives only the agent’s name, the file path, the hour, the number of edits and how many characters the agent wrote.')
];

const CONSENT_FOOTER = [
    L('До вашего согласия статистика не записывается. Пометки, которые вы ставите сами, от согласия не зависят: они хранятся', 'No statistics are recorded before you consent. Marks that you add yourself do not depend on consent: they are kept'),
    L('только на этом компьютере 90 дней, без текста кода. Запись можно в любой момент приостановить кликом по индикатору', 'only on this computer for 90 days, without the code text. You can pause recording at any time by clicking the'),
    L('«DirgelTrue» в строке состояния или командой «DirgelTrue: Пауза/Возобновить запись» — время паузы не учитывается.', '“DirgelTrue” item in the status bar or with the command “DirgelTrue: Pause/Resume Recording” — paused time is not counted.'),
    L('Решение можно изменить командой «DirgelTrue: Согласие на сбор статистики».', 'You can change your decision with the command “DirgelTrue: Statistics Collection Consent”.')
];

const consentDetailServer = (accountLabel?: string): string => [
    ...(accountLabel ? [L(`Учётная запись: ${accountLabel}. Решение относится только к ней.`, `Account: ${accountLabel}. The decision applies only to it.`), ''] : []),
    CONSENT_INTRO,
    '',
    L('На сервер компании (если вы вошли в учётную запись) уходят часовые итоги, одна запись на файл, час и тип:', 'The company server (if you are signed in) receives hourly totals, one record per file, hour and type:'),
    L('• относительный путь файла внутри рабочей папки (например, src/app.ts); для файлов вне рабочей папки — только имя файла;', '• the file path relative to the workspace folder (for example, src/app.ts); for files outside the workspace folder, only the file name;'),
    L('• тип события (ручной ввод, вставка, принятая подсказка, программная правка, записано агентом) и название подключённого вами агента;', '• the event type (typed, paste, accepted suggestion, programmatic edit, written by an agent) and the name of the agent you connected;'),
    L('• сумма длин в символах, число событий и длина самого крупного фрагмента;', '• the total length in characters, the number of events and the length of the largest fragment;'),
    L('• время — только начало часа;', '• the time — only the start of the hour;'),
    L('• случайный идентификатор записи (UUID).', '• a random record identifier (UUID).'),
    '',
    L('Сам код и содержимое файлов никогда не записываются и не отправляются. Изменения файлов вне редактора на сервер не уходят,', 'The code itself and file contents are never recorded or sent. File changes made outside the editor are not sent to the server,'),
    L('кроме объёмов, записанных подключёнными агентами.', 'except amounts written by connected agents.'),
    L('Чтобы отличить вставку, расширение при подозрительных изменениях читает буфер обмена; его содержимое не сохраняется.', 'To recognize a paste, the extension reads the clipboard on suspicious changes; its contents are not saved.'),
    L('На этом компьютере хранятся такие же часовые итоги, 90 дней, а также очередь отправки (записи старше 30 дней не отправляются) и служебные журналы доставки:', 'This computer keeps the same hourly totals for 90 days, plus the send queue (records older than 30 days are not sent) and delivery service logs:'),
    L('в них есть пути файлов и время отправки, они ограничены размером, а не сроком.', 'they contain file paths and send times and are limited by size, not by age.'),
    '',
    ...consentLines('server'),
    '',
    L('Записи привязаны к вашей учётной записи. Тимлид вашей компании по умолчанию видит только общие итоги по компании,', 'Records are tied to your account. By default your company’s team lead sees only company-wide totals,'),
    L('в том числе сколько записал каждый агент и, если приём замечаний включён, сколько замечаний каждого вида.', 'including how much each agent wrote and, if receiving findings is on, how many findings of each kind.'),
    L('Администратор сервера может включить данные по каждому разработчику: страницу разработчика (итоги, файлы, недели),', 'The server administrator can turn on per-developer data: a developer page (totals, files, weeks),'),
    L('отчёт о времени работы в редакторе и ленту событий с именем. По умолчанию всё это выключено. Если страница разработчика включена,', 'a report on time worked in the editor and an event feed with names. All of this is off by default. If the developer page is on,'),
    L('вы видите о себе те же данные по команде «DirgelTrue: Показать мою сводку».', 'you can see the same data about yourself with the command “DirgelTrue: Show My Summary”.'),
    '',
    L('Сервер компании дополнительно сам записывает время получения каждой записи. При выходе из учётной записи, блокировке входа,', 'The company server also records when each record was received. On sign-out, sign-in blocking,'),
    L('множестве неудачных попыток и повторе токена сессии сервер пишет в журнал безопасности хеш IP-адреса, а также может записать тип', 'many failed attempts and session token reuse, the server writes a hash of the IP address to its security log, and may also record the client'),
    L('клиента (User-Agent) и введённый логин. Версия расширения попадает в журнал сервера.', 'type (User-Agent) and the login entered. The extension version goes into the server log.'),
    L('Сроки хранения задаёт администратор сервера; по умолчанию итоги хранятся 90 дней, журнал безопасности — 365 дней.', 'Retention periods are set by the server administrator; by default totals are kept for 90 days, the security log for 365 days.'),
    '',
    L('Если в VS Code отключена телеметрия (настройка telemetry.telemetryLevel), отправка на сервер приостанавливается,', 'If telemetry is off in VS Code (the telemetry.telemetryLevel setting), sending to the server is paused'),
    L('а запись на этом компьютере продолжается.', 'while recording on this computer continues.'),
    '',
    ...CONSENT_FOOTER
].join('\n');

const consentDetailLocal = (): string => [
    CONSENT_INTRO,
    '',
    L('На этом компьютере записываются часовые итоги, одна запись на файл, час и тип:', 'This computer records hourly totals, one record per file, hour and type:'),
    L('• относительный путь файла внутри рабочей папки (например, src/app.ts); для файлов вне рабочей папки — только имя файла;', '• the file path relative to the workspace folder (for example, src/app.ts); for files outside the workspace folder, only the file name;'),
    L('• тип события (ручной ввод, вставка, принятая подсказка, программная правка, изменение вне редактора);', '• the event type (typed, paste, accepted suggestion, programmatic edit, change outside the editor);'),
    L('• сумма длин в символах, число событий и длина самого крупного фрагмента;', '• the total length in characters, the number of events and the length of the largest fragment;'),
    L('• время — только начало часа.', '• the time — only the start of the hour.'),
    '',
    L('Сам код и содержимое файлов никогда не записываются. Записи старше 90 дней удаляются.', 'The code itself and file contents are never recorded. Records older than 90 days are deleted.'),
    L('Чтобы отличить вставку, расширение при подозрительных изменениях читает буфер обмена; его содержимое не сохраняется.', 'To recognize a paste, the extension reads the clipboard on suspicious changes; its contents are not saved.'),
    '',
    ...consentLines('local'),
    '',
    L('Статистика хранится только на этом компьютере и никуда не передаётся: в этом режиме расширение не обращается к сети.', 'Statistics are kept only on this computer and are not sent anywhere: in this mode the extension does not access the network.'),
    '',
    ...CONSENT_FOOTER
].join('\n');

/** Текст окна согласия. Без второго параметра — серверный. */
export const consentDetail = (accountLabel?: string, mode: ConsentMode = 'server'): string =>
    mode === 'local' && !accountLabel ? consentDetailLocal() : consentDetailServer(accountLabel);

export const CONSENT_DETAIL = consentDetail();

interface ConsentRecord {
    version: number;
    accepted: boolean;
    decidedAt: string;
}

export type ConsentState = 'accepted' | 'declined' | 'unknown';

/** Текущая учётная запись: key — ключ согласия, label — что показать в окне; null — вход не выполнен. */
export interface ConsentAccount {
    key: string;
    label: string;
}

function parseRecord(rec: unknown): ConsentState {
    const r = rec as ConsentRecord | undefined;
    if (!r || typeof r !== 'object' || r.version !== CONSENT_VERSION || typeof r.accepted !== 'boolean') {
        return 'unknown';
    }
    return r.accepted ? 'accepted' : 'declined';
}

/** Как часто проверять, не решили ли в другом окне: о чужом решении VS Code не сообщает. */
const OTHER_WINDOW_MS = 1_000;

export class RecordingControl implements vscode.Disposable {
    private readonly item: vscode.StatusBarItem;
    private readonly disposables: vscode.Disposable[] = [];
    private readonly listeners = new Set<() => void>();
    private asking: Promise<void> | undefined;
    private known = '';
    private readonly watch: NodeJS.Timeout;

    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly getAccount: () => ConsentAccount | null = () => null,
        private readonly getMode: () => ConsentMode = () => 'server'
    ) {
        this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
        this.item.command = TOGGLE_PAUSE_COMMAND;
        this.disposables.push(
            this.item,
            vscode.commands.registerCommand(TOGGLE_PAUSE_COMMAND, () => this.togglePause()),
            vscode.commands.registerCommand(SHOW_CONSENT_COMMAND, () => this.askConsent())
        );
        this.render();
        this.item.show();
        this.known = this.state();
        // Отказ, согласие и пауза из другого окна действуют и здесь: на учёт строк, проверку кода и индикатор.
        this.watch = setInterval(() => { if (this.state() !== this.known) { this.changed(); } }, OTHER_WINDOW_MS);
        this.watch.unref?.();
    }

    /** Согласие текущей учётной записи (без входа — локальное). */
    public get consent(): ConsentState {
        const account = this.getAccount();
        if (!account) {
            return parseRecord(this.context.globalState.get<ConsentRecord>(CONSENT_KEY));
        }
        return parseRecord(this.byAccount()[account.key]);
    }

    public get paused(): boolean {
        return this.context.globalState.get<boolean>(PAUSE_KEY) === true;
    }

    /** Записывать ли сейчас события: есть согласие и нет паузы. */
    public get recording(): boolean {
        return this.consent === 'accepted' && !this.paused;
    }

    /**
     * Можно ли обращаться к серверу с токеном (отправка событий, лимиты сервера):
     * только вошедшему разработчику с его собственным согласием.
     */
    public get canSend(): boolean {
        return this.getAccount() !== null && this.consent === 'accepted';
    }

    /**
     * Учётная запись сменилась (вход, выход, смена сервера): обновить индикатор, сообщить
     * подписчикам и, если эта учётная запись ещё не решала, спросить её согласие.
     */
    public onAccountChanged(): void {
        this.changed();
        if (this.consent === 'unknown') {
            void this.askConsent();
        }
    }

    public onDidChange(listener: () => void): vscode.Disposable {
        this.listeners.add(listener);
        return { dispose: () => this.listeners.delete(listener) };
    }

    /** Показать окно согласия (одновременно — только одно). Esc — решение не принято. */
    public askConsent(): Promise<void> {
        if (!this.asking) {
            this.asking = this.doAsk().finally(() => { this.asking = undefined; });
        }
        return this.asking;
    }

    public async togglePause(): Promise<void> {
        if (this.consent !== 'accepted') {
            await this.askConsent();
            return;
        }
        await this.context.globalState.update(PAUSE_KEY, !this.paused);
        this.changed();
    }

    public dispose(): void {
        clearInterval(this.watch);
        this.disposables.forEach(d => d.dispose());
        this.listeners.clear();
    }

    private async doAsk(): Promise<void> {
        // Решение относится к учётной записи, для которой показано окно, даже если она сменилась, пока окно было открыто.
        const account = this.getAccount();
        const choice = await vscode.window.showInformationMessage(
            CONSENT_TITLE,
            { modal: true, detail: consentDetail(account?.label, this.getMode()) },
            CONSENT_ACCEPT,
            CONSENT_DECLINE
        );
        if (choice !== CONSENT_ACCEPT && choice !== CONSENT_DECLINE) {
            return; // окно закрыто без решения — спросим снова при следующем запуске
        }
        const rec: ConsentRecord = { version: CONSENT_VERSION, accepted: choice === CONSENT_ACCEPT, decidedAt: new Date().toISOString() };
        if (account) {
            await this.context.globalState.update(CONSENT_BY_ACCOUNT_KEY, { ...this.byAccount(), [account.key]: rec });
        } else {
            await this.context.globalState.update(CONSENT_KEY, rec);
        }
        if (rec.accepted) {
            await this.context.globalState.update(PAUSE_KEY, false);
        }
        this.changed();
    }

    private byAccount(): Record<string, ConsentRecord> {
        const map = this.context.globalState.get<Record<string, ConsentRecord>>(CONSENT_BY_ACCOUNT_KEY);
        return map && typeof map === 'object' && !Array.isArray(map) ? map : {};
    }

    private state(): string {
        return `${this.consent}|${this.paused}`;
    }

    private changed(): void {
        this.known = this.state();
        this.render();
        for (const l of [...this.listeners]) { l(); }
    }

    private render(): void {
        switch (this.consent) {
            case 'unknown':
                this.item.text = L('$(question) DirgelTrue: нужно согласие', '$(question) DirgelTrue: consent needed');
                this.item.tooltip = L('Статистика не записывается: нужно ваше согласие. Нажмите, чтобы посмотреть, что записывается.', 'Statistics are not being recorded: your consent is needed. Click to see what is recorded.');
                break;
            case 'declined':
                this.item.text = L('$(circle-slash) DirgelTrue: выключено', '$(circle-slash) DirgelTrue: off');
                this.item.tooltip = L('Вы не дали согласие — статистика не записывается и не отправляется. Нажмите, чтобы изменить решение.', 'You did not consent — statistics are not recorded or sent. Click to change your decision.');
                break;
            default:
                if (this.paused) {
                    this.item.text = L('$(debug-pause) DirgelTrue: пауза', '$(debug-pause) DirgelTrue: paused');
                    this.item.tooltip = L('Запись на паузе: события не записываются и не засчитываются. Нажмите, чтобы возобновить.', 'Recording is paused: events are not recorded or counted. Click to resume.');
                } else {
                    this.item.text = L('$(record) DirgelTrue: запись', '$(record) DirgelTrue: recording');
                    this.item.tooltip = L('Статистика записывается (без кода: путь файла, тип, длина, час). Нажмите, чтобы приостановить.', 'Statistics are being recorded (no code: file path, type, length, hour). Click to pause.');
                }
        }
    }
}
