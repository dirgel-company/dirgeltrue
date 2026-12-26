/**
 * Точечная правка текста JSON: всё, кроме вставленного или удалённого, остаётся байт в байт — отступы, порядок,
 * запись чисел. Текст должен быть верным JSON; разбор значений здесь не делается. Не зависит от 'vscode'.
 */
interface Item {
    /** Имя свойства; у элемента массива — его номер. */
    key: string | number;
    /** Начало имени свойства или самого элемента. */
    from: number;
    value: number;
    to: number;
}

const skip = (text: string, i: number): number => {
    while (/[\s\uFEFF]/.test(text[i] ?? '')) { i++; }
    return i;
};

function endOfString(text: string, i: number): number {
    for (i++; text[i] !== '"'; i++) { if (text[i] === '\\') { i++; } }
    return i + 1;
}

function endOfValue(text: string, i: number): number {
    if (text[i] === '"') { return endOfString(text, i); }
    if (text[i] !== '{' && text[i] !== '[') {
        while (i < text.length && !/[\s,\]}]/.test(text[i])) { i++; }
        return i;
    }
    let depth = 0;
    do {
        if (text[i] === '"') { i = endOfString(text, i); continue; }
        if (text[i] === '{' || text[i] === '[') { depth++; }
        if (text[i] === '}' || text[i] === ']') { depth--; }
        i++;
    } while (depth > 0);
    return i;
}

/** Содержимое объекта или массива, который начинается в start. */
function itemsOf(text: string, start: number): { items: Item[]; end: number } {
    const object = text[start] === '{';
    const items: Item[] = [];
    let i = skip(text, start + 1);
    while (text[i] !== '}' && text[i] !== ']') {
        const from = i;
        let key: string | number = items.length;
        if (object) {
            i = endOfString(text, i);
            key = JSON.parse(text.slice(from, i)) as string;
            i = skip(text, skip(text, i) + 1);
        }
        const to = endOfValue(text, i);
        items.push({ key, from, value: i, to });
        i = skip(text, to);
        if (text[i] === ',') { i = skip(text, i + 1); }
    }
    return { items, end: i };
}

/** Повторяющееся имя: действует последнее, как у JSON.parse. */
const find = (items: readonly Item[], key: string | number) => items.filter(item => item.key === key).at(-1);

function indentAt(text: string, i: number): string {
    return /^[ \t]*/.exec(text.slice(text.lastIndexOf('\n', i - 1) + 1))![0];
}

/** Добавить элемент в конец массива по пути из имён; недостающие объекты и сам массив создаются. */
export function insertAt(text: string, route: readonly string[], element: unknown): string {
    let start = skip(text, 0);
    let rest = [...route];
    for (let next = find(itemsOf(text, start).items, rest[0]); rest.length > 0 && next; next = rest.length > 0 ? find(itemsOf(text, start).items, rest[0]) : undefined) {
        start = next.value;
        rest = rest.slice(1);
    }
    const name = rest[0];
    const value = rest.slice(1).reduceRight<unknown>((v, key) => ({ [key]: v }), rest.length > 0 ? [element] : element);
    const { items, end } = itemsOf(text, start);
    const last = items.at(-1);
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const unit = /\n([ \t]+)\S/.exec(text)?.[1] ?? '  ';
    // Файл в одну строку остаётся в одну строку.
    const flat = !text.trim().includes('\n');
    const base = indentAt(text, start);
    const inner = last && text.slice(start, last.from).includes('\n') ? indentAt(text, last.from) : base + unit;
    const body = (name === undefined ? '' : `${JSON.stringify(name)}:${flat ? '' : ' '}`)
        + (flat ? JSON.stringify(value) : JSON.stringify(value, null, unit).replace(/\n/g, eol + inner));
    if (last) { return `${text.slice(0, last.to)},${flat ? '' : eol + inner}${body}${text.slice(last.to)}`; }
    return `${text.slice(0, start + 1)}${flat ? body : eol + inner + body + eol + base}${text.slice(end)}`;
}

/** Удалить свойство или элемент вместе с его запятой и отступом. */
export function removeAt(text: string, route: ReadonlyArray<string | number>): string {
    let start = skip(text, 0);
    for (const key of route.slice(0, -1)) { start = find(itemsOf(text, start).items, key)!.value; }
    const { items, end } = itemsOf(text, start);
    const index = items.indexOf(find(items, route.at(-1)!)!);
    const item = items[index];
    if (index > 0) { return text.slice(0, items[index - 1].to) + text.slice(item.to); }
    return items.length > 1 ? text.slice(0, item.from) + text.slice(items[1].from) : text.slice(0, start + 1) + text.slice(end);
}
