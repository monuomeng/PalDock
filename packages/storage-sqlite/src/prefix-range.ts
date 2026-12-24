/**
 * 前缀对应的键范围 [前缀, 前缀最后一个字加一)：SQLite 按字节比文本，最后一个字的码位加一以后，
 * 所有以这个前缀开头的键都落在里面，别的都不在（前缀不能为空；最后一个字是代理对的不会出现，我们的前缀都以「:」收尾）。
 */
export function prefixRange(prefix: string): [string, string] {
  const last = prefix.codePointAt(prefix.length - 1)!;
  return [prefix, prefix.slice(0, -1) + String.fromCodePoint(last + 1)];
}
