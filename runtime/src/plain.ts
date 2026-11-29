/**
 * Words the owner and the stream viewers must never see: the model sometimes names the engine layers or the internal
 * code names of tasks and strategy values in its closing remark or in a strategy reason. They become plain Chinese.
 */
const CODE_NAMES: Array<[RegExp, string]> = [
  [/\bL0\b/g, "自动反射"],
  [/\bL1\b/g, "自动流程"],
  [/\bL2\b/g, "助手"],
  [/\bscavenge_neighborhood\b/g, "逐栋搜刮"],
  [/\bscavenge_nearby\b/g, "搜刮周边箱柜"],
  [/\bshelter_and_lock\b/g, "回屋锁门"],
  [/\bunload_to_base\b/g, "整理入库"],
  [/\bmaintain_needs\b/g, "吃喝包扎"],
  [/\bwatch_tv\b/g, "看电视"],
  [/\bread_book\b/g, "读书"],
  [/\bsafe_logout\b/g, "安全退服"],
  [/\bscavenge\b/g, "搜刮"],
  [/\borganize\b/g, "整理基地"],
  [/\brest\b/g, "在家休息"],
  [/\bfocus\b/g, "重心"],
];

/** Chinese characters plus Chinese punctuation: a space between two of them is never wanted. */
const BETWEEN_CHINESE = /([\u3000-\u303f\u4e00-\u9fff\uff00-\uffef])[ \t]+(?=[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef])/g;

/**
 * Replaces the code names, then closes the gap the substitution leaves inside Chinese text: the model writes
 * "改成 scavenge_nearby" and the owner used to read "改成 搜刮".
 */
export function plainWords(text: string): string {
  return CODE_NAMES.reduce((out, [pattern, word]) => out.replace(pattern, word), text).replace(BETWEEN_CHINESE, "$1");
}
