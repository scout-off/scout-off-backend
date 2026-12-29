import { csvEscapeField } from '../exportController';

describe('csvEscapeField', () => {
  // OWASP CSV Injection trigger characters: = + - @ \t \r
  // Note: negative numbers such as -5 are escaped because they start with '-'.
  // This is intentional: the function cannot distinguish a numeric literal from
  // a formula trigger, so all leading '-' values are neutralized.
  const cases: Array<[string, unknown, string]> = [
    ['plain text', 'hello', 'hello'],
    ['value with comma', 'a,b', '"a,b"'],
    ['value with double quote', 'a"b', '"a""b"'],
    ['value with newline', 'a\nb', '"a\nb"'],
    ['starts with =', '=SUM(A1:A2)', "'=SUM(A1:A2)"],
    ['starts with +', '+1+1', "'+1+1"],
    ['starts with -', '-1-1', "'-1-1"],
    ['starts with @', '@SUM(A1:A2)', "'@SUM(A1:A2)"],
    ['starts with tab', '\tfoo', "'\tfoo"],
    ['starts with carriage return', '\rfoo', "'\rfoo"],
    ['leading whitespace before =', '  =SUM(A1:A2)', "'  =SUM(A1:A2)"],
    ['negative number', -5, "'-5"],
    ['positive number', 5, '5'],
    ['null', null, ''],
    ['undefined', undefined, ''],
  ];

  it.each(cases)('handles %s', (_label, input, expected) => {
    expect(csvEscapeField(input as string)).toBe(expected);
  });
});
