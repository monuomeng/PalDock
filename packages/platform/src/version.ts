/** 比较 major.minor.patch，忽略预发布后缀；解析不了的版本视为不满足。 */
export function versionAtLeast(version: string, minimum: string): boolean {
  const parse = (v: string) => /^(\d+)\.(\d+)\.(\d+)/.exec(v)?.slice(1).map(Number);
  const [have, need] = [parse(version), parse(minimum)];
  if (!have || !need) return false;
  for (let i = 0; i < 3; i++) if (have[i] !== need[i]) return have[i]! > need[i]!;
  return true;
}

/** 执行器的版本比实测过的新：照样能用，报出实测到哪一版（设置页和诊断里标「没测过这个版本」）。 */
export function aboveTested(version: string, tested: string): { testedVersion?: string } {
  return versionAtLeast(tested, version) ? {} : { testedVersion: tested };
}
