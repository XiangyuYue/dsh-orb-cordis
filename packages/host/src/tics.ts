/**
 * 口头禅守卫。
 *
 * 2026-12-06 他列了一串：「这句话稳」「比之前的都重」「这个账我记住了」「我不拦」「你自己掂量」
 * 「很平」「认得实」……听一两次还行，连着几轮就一股 AI 味。这批词的共同点不是"词"，
 * 而是**她老在用同一套动作给他说的话称重、评级、签收**。
 *
 * 所以这里不做禁词表：禁了「稳」，她会换「扎实」接着用，模板换个皮还是模板。
 * 做的是**指出重复本身**——把她最近几条回复里反复出现的说法原样摆给她，换不换由她定。
 * 跟 `spin` 那套（重复调用同一个工具）同源：宿主只负责让她看见自己在重复。
 */

/** 看最近几条回复。太短看不出口头禅，太长会把她早就戒掉的话也算进去。 */
export const TIC_WINDOW = 6

/** 同一个说法出现在几条里才算"用多了"。三条起，是因为两句相同还可能是同一个话题。 */
export const TIC_MIN_REPLIES = 3

/** 一次最多点她几种说法，说多了她只会变成照着改作业。 */
export const TIC_MAX_REPORT = 2

/** 参与比对的片段长度范围：太短（两个字）会撞上正常用词，太长很难重复。 */
const TIC_MIN_GRAM = 3
const TIC_MAX_GRAM = 6

const PUNCTUATION = /[\s，。、！？；：,.!?;:「」『』（）()\[\]…~～—"'“”‘’]/g

/** 去掉标点空白再比：她写「这句话，稳」和「这句话稳」是同一句口头禅。 */
function flatten(text: string): string {
  return text.replace(PUNCTUATION, '')
}

/**
 * 从最近几条回复里挑出反复出现的说法。
 *
 * @param replies - 最近若干条的最终回复正文，旧的在前。
 * @returns 命中次数达标的片段，长的优先，且不会同时报出它的子串。
 */
export function findTics(replies: readonly string[]): string[] {
  const recent = replies.slice(-TIC_WINDOW).map(flatten).filter((text) => text !== '')
  if (recent.length < TIC_MIN_REPLIES) return []
  const counts = new Map<string, number>()
  for (const reply of recent) {
    // 同一条里说三遍不算三个人的口头禅，所以按"出现在几条回复里"计数。
    const seen = new Set<string>()
    for (let size = TIC_MAX_GRAM; size >= TIC_MIN_GRAM; size--) {
      for (let at = 0; at + size <= reply.length; at++) seen.add(reply.slice(at, at + size))
    }
    for (const gram of seen) counts.set(gram, (counts.get(gram) ?? 0) + 1)
  }
  const hits = [...counts.entries()].filter(([, hit]) => hit >= TIC_MIN_REPLIES)
  // 长的先报：既然「这句话稳」命中，就不必再报「这句话」。
  hits.sort((left, right) => right[0].length - left[0].length || right[1] - left[1])
  const picked: string[] = []
  for (const [gram] of hits) {
    if (picked.some((already) => already.includes(gram))) continue
    picked.push(gram)
    if (picked.length >= TIC_MAX_REPORT) break
  }
  return picked
}

/**
 * 把命中的说法写成一条给她看的提醒；没命中就返回空串（调用方据此决定加不加）。
 *
 * 刻意只说事实、不写"请避免重复"这种空话：她要改的是一个具体动作，不是一条纪律。
 */
export function renderTicNudge(tics: readonly string[]): string {
  if (tics.length === 0) return ''
  const list = tics.map((tic) => `「${tic}」`).join('、')
  return `[口头禅提醒 · 插件注入，不是他说的] 你最近几条回复里反复出现 ${list} 这个说法。`
    + '听一两次还好，多几轮就成了套路——这一轮换一种说法，别拿同一个词当结论。'
}
