// edu-cards.js — the educational card library shown by the badge's explainer panel (E1/E2, card v2
// since R132; docs/edu_intervention_proposal.txt sections 3 and 5). DATA + pure helpers; loaded as a
// content script before content.js. Node-testable (tests/edu-explainer.test.js).
//
// Card v2 (R132): every card says one thing — the HOUSE designs this trick to take your money — in
// layers (progressive disclosure):
//   title     curiosity gap or the accusation, short, plain words
//   text      VISIBLE: 1-2 short sentences, the harm / the trick in everyday words
//   efficacy  VISIBLE: one "you can do something" line, shown on its own line with an arrow
//             (harm without efficacy breeds defensive avoidance; proposal section 5, [28][29])
//   more      behind "Xem thêm": mechanism, experiment, numbers; ruin stories only here
//   source    short citation shown under "more" (a string, or {en, vi} when it has words to
//             translate); ref = full reference + every assumption
// Writing workflow (user, R131): write the ENGLISH card first, note its content, then COMPOSE the
// Vietnamese from those notes — never translate sentence by sentence. No "slot" in Vietnamese
// ("game cờ bạc", "game quay thưởng", "nổ hũ"). Address the reader as "bạn"; never "em"/"con".
// The series tag + number shown above the title comes from the panel's category and the card's
// place in it (eduSeriesNumber()), so shared cards get the right number in each series.
// Array order sets each category's order for a first-time viewer (orderEduCards()).

const EDU_CARDS = [
  // Array order (R136) is chosen so EACH category's filtered order is its series order:
  //   social:   social_casino, random_rewards_social, near_miss_social, demo_payouts_social, decree, rikvip
  //   operator: loss_chasing, losses_disguised_as_wins, bonus_wagering, near_miss_operator,
  //             random_rewards_operator, house_edge, gamblers_fallacy, illusion_of_control
  //   ad:       ads_economics, bonus_wagering, rikvip, house_edge
  // The strongest MECHANISM cards (review R135) move up within the arc; huge-number cards are hooks
  // placed between them. Each series still opens with its stakes card. Rule (R136, test L7): a hook
  // card's efficacy line states the lesson and contains no number.
  // No Decree 147 card for operators (R123, user): real-money gambling is known to be illegal in
  // Vietnam; the licensing point only surprises for social casino ("virtual coins only").
  {
    id: 'social_casino',
    categories: ['social'],
    icon: '🃏',
    title: { en: 'Virtual coins, real risk', vi: 'Xu là ảo, rủi ro là thật' },
    text: {
      en: "Social casino games, like Thap Thanh, Ta La or Tien Len Mien Nam on Facebook, are gambling games played with virtual coins you can't cash out. Yet 1 in 4 players moves on to real-money gambling within 6 months.",
      vi: 'Game casino xã hội cho phép bạn chơi cờ bạc bằng xu ảo và không thể rút thành tiền thật, giống như Thập Thành, Tá lả hay Tiến lên miền Nam trên Facebook. Vậy mà cứ 4 người chơi thì có 1 người chuyển sang cờ bạc thật chỉ sau 6 tháng.'
    },
    efficacy: { en: 'The clearest warning sign: starting to pay for coins.', vi: 'Dấu hiệu đáng lo nhất: bắt đầu bỏ tiền mua xu.' },
    more: {
      en: 'Following 409 people who had never gambled online, a study found that within just 6 months 26% had fallen into real gambling, and paying for coins in social casino games was the clearest early sign. Teens who play at 16-17 are 40 percentage points more likely to gamble with money at 18-19. If coins can be swapped for cash or phone cards, it is already gambling.',
      vi: 'Theo dõi 409 người chưa từng chơi cờ bạc online, một nghiên cứu phát hiện: chỉ sau 6 tháng, 26% đã sập bẫy cờ bạc thật, và việc nạp tiền mua xu trong game casino xã hội chính là dấu hiệu báo trước rõ nhất. Ở tuổi teen, ai chơi lúc 16-17 tuổi thì đến 18-19 tuổi có nguy cơ cờ bạc bằng tiền cao hơn 40 điểm phần trăm. Còn nếu xu đổi được ra tiền hay thẻ cào thì đó đã là cờ bạc rồi.'
    },
    source: 'Kim et al., 2015; LSAC review, 2026',
    ref: 'Kim, Wohl, Salmon, Gupta & Derevensky, J Gambling Studies 2015: 409 adult social casino gamers, 26% migrated to online gambling in 6 months, micro-transactions the only predictor; "Simulated gambling games: an integrative review" (Longitudinal Study of Australian Children: 16-17 -> 40 percentage points more likely at 18-19); examples Thập Thành, Tá lả, Tiến lên miền Nam on Facebook: user observation (R134), no number'
  },
  {
    id: 'random_rewards_social',
    categories: ['social'],
    icon: '🎲',
    title: { en: 'Why "one last spin" never is', vi: '"Lần cuối" mà chẳng bao giờ là lần cuối' },
    text: {
      en: 'When you never know which spin will win, it\'s hard to stop at "one last try". Social casino games use the same random rewards as real gambling to keep you playing.',
      vi: 'Không biết lượt nào sẽ trúng, nên "thử thêm lần cuối" cứ kéo dài mãi. Game casino xã hội dùng đúng kiểu thưởng ngẫu nhiên của cờ bạc thật để giữ chân bạn.'
    },
    efficacy: { en: 'A clear limit on spins or minutes keeps this trick from steering you.', vi: 'Đặt giới hạn rõ ràng về số lượt hay số phút sẽ giúp bạn không bị chiêu này thao túng.' },
    more: {
      en: "Gacha pulls and loot boxes work the same way. In Skinner's experiment, pigeons pecked a button to get food, and the ones fed only at random pecked the most, long after the food ran out.",
      vi: 'Quay gacha, mở rương trong game cũng y như vậy. Trong thí nghiệm của Skinner, chim bồ câu mổ vào nút để được thức ăn, và con nào chỉ được thưởng ngẫu nhiên lại mổ nhiều nhất, kể cả khi thức ăn đã hết từ lâu.'
    },
    source: 'Skinner, 1953',
    ref: 'Variable-ratio reinforcement: B.F. Skinner, Science and Human Behavior (1953); Murch & Clark, The Neuroscientist 2016; gacha / loot boxes as the same random-reward schedule (analogy, no number)'
  },
  {
    id: 'near_miss_social',
    categories: ['social'],
    icon: '🎯',
    title: { en: "A near-miss isn't bad luck", vi: '"Xém trúng" đâu phải do xui' },
    text: {
      en: 'Gambling games often stop just one symbol short of a win. That "so close" feeling makes your brain react almost like a real win, so you want to spin again.',
      vi: 'Game quay thưởng hay dừng ở kiểu chỉ thiếu đúng một biểu tượng là trúng. Cảm giác "tí nữa là được" khiến não phản ứng gần như khi thắng thật, thế là bạn lại muốn quay tiếp.'
    },
    efficacy: { en: 'A near-miss is still a loss: there is no "the next one is mine".', vi: 'Xém trúng vẫn là thua, chẳng có chuyện "lần sau chắc trúng".' },
    more: {
      en: 'Brain scans show that near-misses light up the same reward areas as wins.',
      vi: 'Ảnh chụp não cho thấy lúc xém trúng sáng lên đúng những vùng sáng lên khi thắng.'
    },
    source: 'Clark et al., 2009',
    ref: 'Clark et al., Neuron 2009 (near-misses recruit win-related brain circuitry); Murch & Clark, The Neuroscientist 2016'
  },
  {
    id: 'demo_payouts_social',
    categories: ['social'],
    icon: '🆓',
    title: { en: 'Why free play feels so easy to win', vi: 'Chơi thử sao mà dễ thắng thế?' },
    text: {
      en: 'Many sites make their free versions unusually generous: on some, every 1 you bet pays back 5. Easy wins make players confident, so they bet bigger once real money is involved.',
      vi: 'Nhiều trang để bản chơi thử "hào phóng" bất thường, có trang cứ cược 1 là được trả 5. Thắng dễ quá, người chơi tự tin hẳn lên, rồi mạnh tay cược lớn khi chuyển sang tiền thật.'
    },
    efficacy: { en: 'Winning in free play tells you nothing about winning with real money.', vi: 'Thắng ở bản chơi thử chẳng nói lên gì khi chơi bằng tiền thật.' },
    more: {
      en: 'A check of 117 gambling sites found 39% paid out more than was bet in demo mode, up to 520%. In an experiment, people who tried a generous demo bet much more once they played for real. One in three teens believes social casino games make them better at real gambling.',
      vi: 'Khi kiểm tra 117 trang cờ bạc, 39% trang trả thưởng nhiều hơn tiền cược ở bản chơi thử, cao nhất tới 520%. Trong một thí nghiệm, ai chơi thử bản "hào phóng" thì khi chơi thật cược lớn hơn hẳn. Cứ 3 bạn tuổi teen thì có 1 bạn tin chơi casino xã hội giúp mình chơi cờ bạc thật giỏi hơn.'
    },
    source: 'Sévigny et al., 2005; Frahn et al., 2015',
    ref: 'Sévigny et al., Computers in Human Behavior 2005 (117 sites, 39% > 100% in demo, max 520%; "5 times" = 520% rounded down); Frahn, Delfabbro & King, J Gambling Studies 2015 (inflated 150% demo -> bigger real bets); BMC Public Health 2018, PMC6180495 (33% of adolescents believe social casino play improves gambling success)'
  },
  {
    id: 'decree_147_social',
    categories: ['social'],
    icon: '⚖️',
    title: { en: 'Every online card game in Vietnam is released illegally', vi: 'Game bài online ở Việt Nam đều phát hành trái phép' },
    text: {
      en: 'Since 25/12/2024, Vietnam no longer licenses online games with playing cards or casino play. So every online card game you see now is released illegally, even the virtual-coin ones.',
      vi: 'Từ 25/12/2024, Việt Nam không còn cấp phép cho game online có lá bài hay mô phỏng casino. Vì thế, mọi game bài online bạn thấy bây giờ đều phát hành trái phép, kể cả loại chỉ chơi bằng xu ảo.'
    },
    efficacy: { en: 'Any online card game asking you to top up is certainly an illegal game.', vi: 'Game bài online nào kêu gọi nạp tiền thì chắc chắn là game bất hợp pháp.' },
    more: {
      en: "Decree 147/2024/ND-CP; ZingPlay closed its card games on 15/2/2025, leaving no licensed card game. Playing with virtual coins is not a crime for you; the company releasing the game is the one breaking the law.",
      vi: 'Theo Nghị định 147/2024/NĐ-CP. ZingPlay đã đóng game bài từ 15/2/2025, nên hiện không còn game bài nào được cấp phép. Chơi bằng xu ảo thì bạn không phạm luật; bên phát hành game mới là bên làm trái phép.'
    },
    source: { en: 'Decree No. 147/2024/ND-CP', vi: 'Nghị định 147/2024/NĐ-CP' },
    // "trái phép" (illegal to RELEASE), aimed at the provider: playing a free card game is not a
    // crime, and saying so would be false and frighten the anxious reader (proposal section 5).
    ref: 'Decree 147/2024/ND-CP (effective 25/12/2024); Thanh Niên 14/11/2024 and CafeF 17/2/2025 on the ZingPlay closure'
  },
  {
    id: 'ads_economics',
    categories: ['ad'],
    icon: '💸',
    title: { en: 'Ad money worth 64,000 years of pay', vi: 'Tiền quảng cáo bằng 64.000 năm lương' },
    text: {
      en: "In 2024 a gambling company in the Philippines spent about 5,900 billion VND on ads, as much as one Vietnamese worker would earn in 64,000 years. It could afford that because players brought in over 5 times as much.",
      vi: 'Năm 2024, một công ty cờ bạc ở Philippines chi khoảng 5.900 tỷ đồng cho quảng cáo, bằng tiền lương của một người Việt Nam làm việc suốt 64.000 năm. Họ dám chi vì tiền thu từ người chơi còn gấp hơn 5 lần.'
    },
    efficacy: { en: 'Every gambling ad you see is an investment they plan to win back from you.', vi: 'Mỗi quảng cáo cờ bạc bạn thấy là một khoản đầu tư mà họ định thu lại từ chính bạn.' },
    more: {
      en: '5,900 billion / (7.7 million VND a month x 12). A gambling site will pay 0.9-3 million VND to win one new player, and a US operator earns that back from the player in about a month.',
      vi: 'Lấy 5.900 tỷ chia cho thu nhập bình quân 7,7 triệu đồng/tháng × 12 tháng. Nhà cái sẵn sàng chi 0,9-3 triệu đồng để có thêm một người chơi, và một nhà cái ở Mỹ chỉ cần khoảng một tháng để thu lại khoản đó.'
    },
    source: { en: 'DigiPlus 2024; General Statistics Office of Vietnam 2024; DraftKings 2024', vi: 'DigiPlus 2024; Tổng cục Thống kê 2024; DraftKings 2024' },
    // 13.383 bn PHP x ~440 VND/PHP = ~5,890 bn VND; / (7.7 M x 12 = 92.4 M VND) = ~63,700 years.
    // Revenue 75.2 bn PHP / 13.4 bn = 5.6x. CPA 35-120 USD and ARPMUP 106 USD at ~25,000 VND/USD.
    ref: 'DigiPlus 2024 results release (revenue PHP 75.2 bn); DigiPlus investor presentation March 2025 (advertising and promotion PHP 13.383 bn; not opened in the dev environment, R124); ~440 VND/PHP (2024); Vietnam Statistics Office: 2024 average worker income 7.7 M VND/month; scaleo.io (cost per depositing player 35-120 USD, industry estimate); DraftKings 2024 10-K (ARPMUP 106 USD); ~25,000 VND/USD'
  },
  {
    id: 'loss_chasing',
    categories: ['operator'],
    icon: '🔁',
    title: { en: 'Chasing losses: the most expensive trap', vi: 'Thua rồi cố gỡ: cái bẫy đắt nhất' },
    text: {
      en: 'Losing hurts about twice as much as winning feels good, so the more people lose, the bigger they bet to win it back.',
      vi: 'Mất tiền làm người ta xót gần gấp đôi niềm vui khi thắng, nên càng thua lại càng muốn cược lớn để "gỡ".'
    },
    efficacy: { en: "Money you've lost is gone. Not chasing it is how you beat this trick.", vi: 'Tiền thua rồi là mất rồi. Không cố gỡ chính là cách thắng chiêu này.' },
    more: {
      en: 'Researchers see chasing as the clearest sign that gambling for fun has turned harmful. In 2024 a young man in Quang Ninh sent 5.03 billion VND to a poker app in 4 days, lost it all, and was charged with gambling.',
      vi: 'Giới nghiên cứu coi việc cố gỡ là dấu hiệu rõ nhất cho thấy chơi cho vui đã thành cờ bạc gây hại. Năm 2024, một thanh niên ở Quảng Ninh chuyển 5,03 tỷ đồng vào một app poker chỉ trong 4 ngày, thua sạch và bị khởi tố tội đánh bạc.'
    },
    source: 'Tversky & Kahneman, 1992; Zhang & Clark, 2020; CafeF, 2026',
    ref: 'Loss aversion ~2.25: Tversky & Kahneman, J Risk and Uncertainty 1992; Zhang & Clark, Current Opinion in Behavioral Sciences 2020; Quảng Ninh case (8-12/10/2024, 33 transfers, 5.03 bn VND, charged with "Đánh bạc" 25/2/2026): CafeF'
  },
  {
    id: 'losses_disguised_as_wins',
    categories: ['operator'],
    icon: '🎉',
    title: { en: 'Losing, yet congratulated?', vi: 'Thua mà vẫn được chúc mừng?' },
    text: {
      en: 'Bet 10,000 VND, get 5,000 back, and the game still flashes lights and plays victory music. Your body reacts as if you won, even though you just lost money.',
      vi: 'Cược 10.000 đồng, nhận lại 5.000 đồng, vậy mà game vẫn nháy đèn, bật nhạc chiến thắng. Cơ thể bạn phản ứng như vừa thắng, dù thật ra vừa mất tiền.'
    },
    efficacy: { en: 'To know if you won, compare what you got back with what you bet.', vi: 'Thắng hay thua, chỉ cần so tiền nhận về với tiền đã cược.' },
    more: {
      en: 'In a 2010 experiment, players\' sweat response to these "losses disguised as wins" was almost the same as to real wins, and clearly higher than to plain losses.',
      vi: 'Trong một thí nghiệm năm 2010, mức đổ mồ hôi của người chơi khi "thua trá hình" gần bằng lúc thắng thật, và cao hẳn so với lúc thua bình thường.'
    },
    source: 'Dixon et al., 2010',
    ref: 'Dixon, Harrigan, Sandhu, Collins & Fugelsang, "Losses disguised as wins in modern multi-line video slot machines", Addiction 2010 (40 novices; skin conductance similar for wins and LDWs)'
  },
  {
    id: 'bonus_wagering',
    categories: ['operator', 'ad'],
    icon: '🎁',
    title: { en: 'Want to cash out a 1-million bonus? Bet 30 million first', vi: 'Muốn rút 1 triệu thưởng? Cược đủ 30 triệu đã' },
    text: {
      en: '"1 million free for new accounts" always comes with a catch: you have to bet many times that amount before you can withdraw, and along the way most of the bonus flows back to the house.',
      vi: 'Quảng cáo "tặng 1 triệu cho tài khoản mới" luôn có điều kiện đi kèm: phải cược gấp nhiều lần số đó mới rút được, và trong lúc cược, phần lớn tiền thưởng đã chạy ngược về túi nhà cái.'
    },
    efficacy: { en: 'See a "free money" ad? Look for the wagering requirement: that is the real price.', vi: 'Thấy quảng cáo "tiền miễn phí", cứ tìm dòng "điều kiện cược": đó mới là cái giá thật.' },
    more: {
      en: "With a 30x requirement you bet 30 million; even at roulette you'd lose about 810,000 VND on average. The UK competition regulator found such terms made people play longer than they wanted before they could get their own money out.",
      vi: 'Với điều kiện cược 30 lần, bạn cần cược đủ 30 triệu, và kể cả chơi roulette thì trung bình cũng mất khoảng 810.000 đồng. Cơ quan cạnh tranh của Anh từng kết luận nhiều điều khoản kiểu này khiến người chơi phải chơi lâu hơn ý muốn mới rút được tiền của chính mình.'
    },
    source: { en: 'UK CMA, 2018; worked example', vi: 'UK CMA, 2018; ví dụ tính toán' },
    // 30x is a worked example, not one site's terms. 30,000,000 x 1/37 = ~810,800 VND.
    ref: 'UK Competition and Markets Authority, online gambling investigation (2017-2018); "1 million for new accounts" and 30x are worked examples; roulette edge 1/37'
  },
  {
    id: 'rikvip',
    categories: ['ad', 'social'],
    icon: '🎴',
    title: { en: '43 million accounts, nearly 10,000 billion VND', vi: '43 triệu tài khoản, gần 10.000 tỷ đồng' },
    text: {
      en: "Vietnam's Rikvip card-game ring (2015-2017) drew almost 43 million accounts and took in over 9,800 billion VND. Its leaders pocketed more than 4,700 billion, all of it players' money.",
      vi: 'Đường dây game bài Rikvip (2015-2017) lôi kéo gần 43 triệu tài khoản và thu về hơn 9.800 tỷ đồng. Những kẻ cầm đầu bỏ túi hơn 4.700 tỷ, toàn bộ là tiền của người chơi.'
    },
    efficacy: { en: 'Card games with cash-out are gambling in disguise: the money only flows one way.', vi: 'Game bài đổi thưởng là cờ bạc trá hình: tiền chỉ chảy về một phía.' },
    more: {
      en: "From the police investigation's conclusions. The Rikvip name still shows up on new gambling sites today.",
      vi: 'Theo kết luận điều tra của cơ quan công an. Đến nay cái tên Rikvip vẫn xuất hiện trên các trang cờ bạc mới.'
    },
    source: { en: 'Investigation conclusion, Rikvip case', vi: 'Kết luận điều tra vụ án Rikvip' },
    ref: 'RikVip / Tip.Club case (18/4/2015-29/8/2017): 42,956,718 accounts, revenue > 9,853 bn VND, individuals profited > 4,713 bn VND (investigation conclusions, suckhoedoisong.vn); "still shows up": this project\'s hijack data (rikvip.forex, training/data)'
  },
  {
    id: 'near_miss_operator',
    categories: ['operator'],
    icon: '🎯',
    title: { en: 'A near-miss still costs money', vi: '"Xém trúng" vẫn là mất tiền' },
    text: {
      en: 'Gambling games often stop just one symbol short of a win. That "so close" feeling makes your brain react almost like a win, so you bet again, even though you just paid for a loss.',
      vi: 'Game quay thưởng hay dừng ở kiểu chỉ thiếu đúng một biểu tượng là trúng. Cảm giác "tí nữa là được" khiến não phản ứng như vừa thắng, thế là bạn lại đặt tiếp, dù lượt vừa rồi đã mất tiền thật.'
    },
    efficacy: { en: 'So close is still a loss, paid with real money.', vi: 'Xém trúng vẫn là thua, và tiền mất là tiền thật.' },
    more: {
      en: 'Brain scans show that near-misses light up the same reward areas as wins.',
      vi: 'Ảnh chụp não cho thấy lúc xém trúng sáng lên đúng những vùng sáng lên khi thắng.'
    },
    source: 'Clark et al., 2009',
    ref: 'Clark et al., Neuron 2009; Murch & Clark, The Neuroscientist 2016'
  },
  {
    id: 'random_rewards_operator',
    categories: ['operator'],
    icon: '🕊️',
    title: { en: "Gambling games train you like Skinner's pigeons", vi: 'Game cờ bạc "huấn luyện" bạn như chim bồ câu' },
    text: {
      en: 'In an experiment, pigeons pecked a button to get food, and the ones fed only at random pecked the most, even long after the food ran out. Gambling games use the same random rewards to keep you playing.',
      vi: 'Trong một thí nghiệm, chim bồ câu mổ vào nút để được thức ăn, và con nào chỉ được thưởng ngẫu nhiên lại mổ nhiều nhất, kể cả khi thức ăn đã hết từ lâu. Game cờ bạc dùng đúng kiểu thưởng ngẫu nhiên đó để giữ chân bạn.'
    },
    efficacy: { en: 'Knowing you are being "trained" is the first step to not falling for it.', vi: 'Biết mình đang bị "huấn luyện" là bước đầu để không bị dắt mũi.' },
    more: {
      en: 'Psychologist B.F. Skinner showed that rewards arriving at random build the hardest habits to break. In people, gambling is the textbook example.',
      vi: 'Nhà tâm lý học B.F. Skinner đã chỉ ra: phần thưởng đến một cách ngẫu nhiên tạo ra thói quen khó bỏ nhất. Ở con người, cờ bạc chính là ví dụ tiêu biểu.'
    },
    source: 'Skinner, 1953',
    ref: 'B.F. Skinner, Science and Human Behavior (1953): variable-ratio schedules and the gambling parallel; Murch & Clark, The Neuroscientist 2016'
  },
  {
    id: 'house_edge',
    categories: ['operator', 'ad'],
    icon: '🏦',
    title: { en: "Why the house isn't afraid of jackpots", vi: 'Vì sao nhà cái không sợ bạn "nổ hũ"?' },
    text: {
      en: 'Every round is designed to favour the house. A few players win big, but over millions of bets the house almost surely profits, and those jackpots become its free ads.',
      vi: 'Ván nào cũng được thiết kế sẵn để nhà cái có lợi hơn. Vài người có thể thắng lớn, nhưng qua hàng triệu lượt cược, nhà cái gần như chắc chắn có lời, và chính những lần "nổ hũ" ấy lại thành quảng cáo miễn phí cho họ.'
    },
    efficacy: { en: 'The longer you play, the more the odds tilt toward the house.', vi: 'Chơi càng lâu, cán cân càng nghiêng về phía nhà cái.' },
    more: {
      en: 'At roulette, of every 1,000,000 VND bet, the house keeps about 27,000 VND on average.',
      vi: 'Với roulette, cứ 1 triệu đồng được cược thì trung bình nhà cái giữ lại khoảng 27.000 đồng.'
    },
    source: { en: 'Roulette: 1/37 = 2.7%', vi: 'Roulette: 1/37 = 2,7%' },
    ref: 'European roulette: 1 zero in 37 pockets = 2.7% house edge (law of large numbers); jackpot boasts in gambling ads: observation, no number'
  },
  {
    id: 'gamblers_fallacy',
    categories: ['operator'],
    icon: '🎡',
    title: { en: '26 blacks in a row, so next must be…?', vi: '26 lần ra đen, lần sau chắc ra…?' },
    text: {
      en: 'In 1913 at Monte Carlo, roulette landed on black 26 times in a row. Players piled onto red and lost heavily.',
      vi: 'Năm 1913 ở Monte Carlo, roulette ra đen 26 lần liền. Người chơi đổ dồn tiền vào đỏ và thua đậm.'
    },
    efficacy: { en: 'There is no rule that "after enough losses, a win is due": each spin starts fresh, whatever came before.', vi: 'Không có quy luật "thua mãi rồi cũng đến lượt thắng": mỗi ván là một lần mới, chẳng liên quan gì ván trước.' },
    more: {
      en: "Red's chance is just under 50% on every single spin. The mistake is now called the gambler's fallacy.",
      vi: 'Lượt nào thì đỏ cũng chỉ có xác suất gần 50%. Kiểu nghĩ sai này nay được gọi là "ngụy biện của con bạc".'
    },
    source: 'Monte Carlo, 1913',
    ref: 'Monte Carlo Casino, 18 August 1913 (the "Monte Carlo fallacy"); European roulette: 18 red pockets of 37 = 48.6% ("gần 50%" / "just under 50%")'
  },
  {
    id: 'illusion_of_control',
    categories: ['operator'],
    icon: '🎟️',
    title: { en: "Picking your own numbers doesn't make you luckier", vi: 'Tự chọn số không làm bạn may hơn' },
    text: {
      en: 'People who chose their own lottery ticket wanted 4 times more to sell it than people handed one, though the odds were identical. A "stop" button gives the same fake feeling of control.',
      vi: 'Người được tự chọn vé số đòi giá bán lại cao gấp 4 lần người được phát sẵn, dù cơ hội trúng như nhau. Nút "dừng" trong game cờ bạc cũng chỉ cho bạn cảm giác kiểm soát giả như vậy.'
    },
    efficacy: { en: 'Whenever you press, the result is still random.', vi: 'Bấm lúc nào thì kết quả vẫn là ngẫu nhiên.' },
    more: {
      en: "Ellen Langer's 1975 experiment: over 8 USD versus about 2 USD for the same 1 USD ticket.",
      vi: 'Thí nghiệm của Ellen Langer năm 1975: cùng một tờ vé 1 USD, người tự chọn đòi hơn 8 USD, người được phát sẵn chỉ đòi khoảng 2 USD.'
    },
    source: 'Langer, 1975',
    ref: 'Langer, "The illusion of control", Journal of Personality and Social Psychology 1975 (over 8 USD vs about 2 USD: 4x)'
  }
];

const EDU_CATEGORIES = ['operator', 'social', 'ad'];

// Cards for one category, in library order (= the series order, card v2 arc: stakes -> trick
// revealed -> scale -> empowerment). First cards: social -> social_casino (definition + harm),
// operator -> loss_chasing (harm first, user R130), ad -> ads_economics. Mechanisms shared by social
// casino and real-money gambling (near-miss, random rewards) have one card PER category.
function eduCardsFor(category) {
  return EDU_CARDS.filter((card) => card.categories.includes(category));
}

// The card's fixed number in its category's series (1-based), shown as "Thủ đoạn của nhà cái #2".
// Fixed by library order, not by rotation, so a card keeps its number whenever it is shown.
function eduSeriesNumber(category, cardId) {
  return eduCardsFor(category).findIndex((card) => card.id === cardId) + 1;
}

// ---------- E2: rotation + local counters (proposal section 4) ----------
// Both live in chrome.storage.local, written by content.js; never uploaded. Shapes:
//   eduCardHistory = { lastShown: {cardId: ms}, lastCardId }
//   eduStats       = { opened, next, closedFast, expanded, shown: {cardId: count},
//                      closedFastByCard: {cardId: count}, expandedByCard: {cardId: count} }
//   (expanded = "Xem thêm" opened: the first signal for the two-audience hypothesis, proposal section 2)
const EDU_HISTORY_STORAGE_KEY = 'eduCardHistory';
const EDU_STATS_STORAGE_KEY = 'eduStats';
// A panel closed this soon after opening counts as "dismissed fast" (likely unread). Placeholder.
const EDU_CLOSED_FAST_MS = 2000;

// Card order for one panel opening: never-shown cards first (library order, so a first-time
// viewer still starts on the category's defining card), then least recently shown — which also
// keeps a card from repeating within 7 days whenever the category has enough cards. The card shown
// last ANYWHERE never comes first if the category has another, so no card shows twice in a row.
function orderEduCards(category, history) {
  const lastShown = (history && history.lastShown) || {};
  const ordered = eduCardsFor(category)
    .map((card, index) => ({ card, index, at: Number(lastShown[card.id]) || 0 }))
    .sort((a, b) => a.at - b.at || a.index - b.index)
    .map((entry) => entry.card);
  if (ordered.length > 1 && history && ordered[0].id === history.lastCardId) ordered.push(ordered.shift());
  return ordered;
}

// Pure updates; content.js stores the results. `event`: 'opened' | 'shown' | 'next' | 'closedFast' |
// 'expanded'.
function recordEduCardShown(history, cardId, now) {
  return { lastShown: { ...((history && history.lastShown) || {}), [cardId]: now }, lastCardId: cardId };
}
// Per-card counters (R136): 'shown', 'closedFast' and 'expanded' are also kept per card (shown,
// closedFastByCard, expandedByCard) so card-level questions can be checked on real browsing — e.g.
// is the pigeon card closed fast more often (resistance)? do mechanism cards get "Xem thêm" opened
// more than number cards? (proposal section 6 review notes).
const EDU_PER_CARD_EVENTS = { shown: 'shown', closedFast: 'closedFastByCard', expanded: 'expandedByCard' };
function recordEduEvent(stats, event, cardId) {
  const base = stats || {};
  const next = {
    opened: 0, next: 0, closedFast: 0, expanded: 0,
    ...base,
    shown: { ...(base.shown || {}) },
    closedFastByCard: { ...(base.closedFastByCard || {}) },
    expandedByCard: { ...(base.expandedByCard || {}) }
  };
  if (event !== 'shown') next[event] = (next[event] || 0) + 1;
  const perCard = EDU_PER_CARD_EVENTS[event];
  if (perCard && cardId) next[perCard][cardId] = (next[perCard][cardId] || 0) + 1;
  return next;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    EDU_CARDS, EDU_CATEGORIES, eduCardsFor, eduSeriesNumber, orderEduCards, recordEduCardShown, recordEduEvent,
    EDU_HISTORY_STORAGE_KEY, EDU_STATS_STORAGE_KEY, EDU_CLOSED_FAST_MS
  };
}
