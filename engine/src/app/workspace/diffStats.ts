const TEST_FILE = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$/;

export function isTestFile(path: string): boolean {
  return TEST_FILE.test(path);
}

// Lines added to files that are not tests: a task may ask for tests, and they should not count against its size.
export function countAddedLines(diff: string): number {
  let counted = 0;
  let inTest = false;
  let inHeader = false;
  for (const line of diff.split('\n')) {
    const header = /^diff --git a\/.+ b\/(.+)$/.exec(line);
    if (header !== null) {
      inTest = isTestFile(header[1] ?? '');
      inHeader = true;
    } else if (line.startsWith('@@')) inHeader = false;
    else if (!inHeader && !inTest && line.startsWith('+')) counted++;
  }
  return counted;
}
