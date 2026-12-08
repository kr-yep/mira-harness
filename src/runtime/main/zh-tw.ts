/** Simplified → Traditional repair for text shown to the user (owner 2026-11-28: no mixed scripts). The local Qwen
 * Main sometimes drifts into Simplified Chinese, from one character to a whole paragraph.
 *
 * Converting everything is wrong: many characters are valid Traditional text too (里長, 干擾, 皇后, 斗六, 伙食, 范先生).
 * The detector below holds only characters that are not normal Traditional text, so a Traditional line never counts.
 * Each line is then judged by how many it holds: two or more → the line is Simplified and OpenCC (cn → tw, characters
 * only) converts it; exactly one → OpenCC converts a short window around that character and only that character is
 * taken back; none → untouched. Fenced and inline code is never touched. */
import * as OpenCC from 'opencc-js';

// Characters that are Simplified-only in everyday Taiwan writing. Excluded on purpose: characters that are also
// valid or common Traditional (范 云 斗 伙 涂 叶 据 冲 丰 叙 咏 够 夸 尔 庄 异 强 挂 猪 着 筑 脉 脚 虫 踪 内 况 减 愿 胜)
// The one-to-many ones (发 历 复 脏 钟 当 获 汇 签 须) are Simplified-only as well, so they count (review 2026-11-29:
// 「頭发」 stayed half converted); OpenCC picks their Traditional form from the window around them.
const ONE_TO_MANY='发历复脏钟当获汇签须';
// 两: run-09 (2026-11-30) 「還有两項」 came back unchanged because it was missing here.
const DETECT=ONE_TO_MANY+'两这们说个为会时来对过还问题现实应该务关点动东车长开门见号书习学读写话语认识让进运选际线经给结绝统纪级约红网络继续记录么吗图输处间觉样变办带边总编码检转换数库议论专项设计头单买卖简体验证请谢错误闻页领备杂优势队随机气业种铁银钱阶阳阴陆险难顾额风飞饭马鱼鸟龙齐远连递适释维织终细组绍绘综缩罗职联肤脑节药虑补观规视览亲诉词译试诗详课调谁谈质购贵费资赶趋跃践软轮较辅达迁违迟钢铅锁镜闹闭阅陈隐雾顺预频颗显飘饮馆驱鲜鸡麦齿龟参装讲师严临举义乐乱争亏产亩仅从仓价众传伤伦侧侨俭债倾储儿党兰兴养兽净凤凭击刘则刚创删剧劝劳势勋区医华协卢卫却厂厅压厌县双变叹吓员呜响哑唤啰园围国圆圣场坏块坚坛坝坟坠垄垒执报壮声夹夺奋妇妈娱婴孙宁宝审宪宽宾寻导寿将尘尝层属岁岛峡币帅帐帮广庆库应庙废张弹归彻径忆忧怀态怜恋恶恼悬惊惧惨惯愤戏战扑扩扫扬扰抚抛抢护担拟拥拦择挡挤挥损掳掷揽搁摄摆敌斩断无旧旷昼晒晓晕暂术杀权条杨极构枪柜标栏树桥梦楼欢欧歼残毕汉汤沟没沦沧泪泽洁浅测济浏浓润涨渐湾湿满滚灭灯灵灾烂热爱爷牵犹狱独猎献环玛琐电画畅疗疮疯瘾监盖盘矫础硕确碍礼祸离积称稳穷窃竞笔笼筛类粮紧纤纳纵纷纸练绅绑绕绩绪绿缓缘罚罢聪肃肠胀胁胆腾舰艺芦苍苏荐荡莲营萧蓝虚蚀蛮衔袭誉订讨训讯许访评诈诊诚诞询误诸谋谎谓谨谱贝负贡财责败货贯贴贷赏赔赖赚赛赞赠赵轨轰轻载辆辈辉辞辽逊逻遗邓邮邻郑酱鉴针钓钥铜铺链销锅锻镇闪闯闲闷阀阵隶雏静韦韩顶顽顿颜饥饰饱驶驾骂骑骗鸣';
const SIMPLIFIED_ONLY=new Set([...DETECT]);
// 山里 / 水里 are left out: they are also place names (南投水里鄉).
const LI=/([這那哪心家夜手眼腦屋城懷袋局子話字表圈])里/g;
// Japanese text uses kanji that look Simplified (会, 学); a line holding two or more kana is not Chinese and is left
// alone. Only real kana count: the middle dot ・ and the long mark ー also sit in the katakana block and appear in
// Chinese names (史蒂夫・乔布斯), and one の can be a Chinese joke (final review 2026-11-29).
const KANA=/[ぁ-ゖァ-ヺ]/gu;
const japanese=(s:string)=>(s.match(KANA)?.length??0)>=2;
// OpenCC writes 臺 for 台; Taiwan usage writes 台 (台北, 台灣), so a line that had 台 and no 臺 keeps 台.
const keepTai=(raw:string,out:string)=>raw.includes('台')&&!raw.includes('臺')?out.split('臺').join('台'):out;
// 几 is also Traditional (茶几); before a measure word or 乎 it is the Simplified 幾 (run-03: 這几種).
// Ablation 2026-12-01 added 處 and other measure words (「几處容易看漏的」); 茶几 stays.
const JI=/(?<!茶)几(?=[個个種种次天年月週周位點点分秒件本張张塊块句條条項项步遍回趟樣样千百萬万十乎處处歲岁人家所份段頁页間间層层篇封首部場场輛辆杯碗口下眼招成])/g;
// Variant forms Taiwan writing never uses, seen in real Qwen replies (ablation 2026-12-01: 情况, 越强, 剛起牀). Each has one
// Taiwan form, so it is replaced wherever it appears; they stay out of the detector so they never mark a line Simplified.
const VARIANTS:Array<[RegExp,string]>=[[/况/g,'況'],[/强/g,'強'],[/牀/g,'床']];
// 内存 / 显存 are never Taiwan words (內 is U+5167; 内 here is U+5185), so they are replaced on every line, also when
// they are the line's only Simplified text (review 2026-11-29: 「内存不足」 came back unchanged). 顯存 is the same
// mainland term in Traditional characters (run-05 a5: 「12–16GB 顯存」).
const always=(s:string)=>s.split('显存').join('顯示記憶體').split('顯存').join('顯示記憶體').split('内存').join('記憶體');
const local=(s:string)=>VARIANTS.reduce((t,[re,tw])=>t.replace(re,tw),s.replace(LI,'$1裡').replace(JI,'幾'));
// Mainland computing terms with one clear Taiwan counterpart, applied only to lines already judged Simplified.
// OpenCC's own phrase table ('twp') is not used: it turns 参数 into 引數. 程序 and 质量 are left out: outside computing
// they mean 程序 (procedure) and 質量 (mass).
const TERMS:Array<[string,string]>=[['显存','顯示記憶體'],['内存','記憶體'],['硬件','硬體'],['软件','軟體'],['视频','影片'],['信息','資訊'],['网络','網路'],['默认','預設'],['服务器','伺服器'],['数据库','資料庫'],['数据','資料'],['鼠标','滑鼠'],['屏幕','螢幕'],['打印','列印'],['文件夹','資料夾'],['优化','最佳化'],['接口','介面'],['代码','程式碼']];
let opencc:((text:string)=>string)|undefined;
const cc=(text:string)=>(opencc??=OpenCC.Converter({from:'cn',to:'tw'}))(text);
let back:((text:string)=>string)|undefined;
const toCn=(text:string)=>(back??=OpenCC.Converter({from:'tw',to:'cn'}))(text);
const count=(text:string)=>{let n=0;for(const ch of text)if(SIMPLIFIED_ONLY.has(ch))n++;return n;};
/** True when the text reads as Simplified Chinese (two or more Simplified-only characters). */
export const looksSimplified=(text:string)=>count(text)>=2;
/** The Traditional form of chars[i] read from a short window around it. OpenCC's phrase table is Simplified, so a
 * one-to-many character between Traditional neighbours (頭发) is read with the neighbours turned Simplified first. */
function resolveAt(chars:string[],i:number):string{
  const start=Math.max(0,i-3),window=chars.slice(start,i+4),text=window.join('');
  const converted=[...cc(ONE_TO_MANY.includes(chars[i]!)?toCn(text):text)];
  return converted.length===window.length?converted[i-start]!:chars[i]!;
}
function repairLine(raw:string):string{
  if(japanese(raw))return raw;
  const line=always(raw),n=count(line);
  if(n>=2){
    // A mixed line (这是頭发): each one-to-many character is settled from its own window first (final review
    // 2026-11-29), then the whole line is converted.
    const chars=[...line];
    chars.forEach((ch,i)=>{if(ONE_TO_MANY.includes(ch))chars[i]=resolveAt([...line],i);});
    let s=chars.join('');for(const [cn,tw] of TERMS)s=s.split(cn).join(tw);return keepTai(raw,cc(s));
  }
  if(n===1){
    const chars=[...line],i=chars.findIndex(ch=>SIMPLIFIED_ONLY.has(ch));
    chars[i]=keepTai(raw,resolveAt(chars,i));
    return local(chars.join(''));
  }
  return local(line);
}
export function toTaiwanTraditional(text:string):string{
  return text.split(/(```[\s\S]*?```|`[^`\n]*`)/g).map((part,i)=>i%2?part:part.split('\n').map(repairLine).join('\n')).join('');
}
