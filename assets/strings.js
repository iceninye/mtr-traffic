// The UI text (Traditional Chinese). One language; app.js reads STRINGS[LANG].
export const STRINGS = {
  tc: {
    title: "屯馬綫列車動態圖",
    sub: "Tuen Ma Line · 實時推算",
    toTum: "往屯門",
    toWks: "往烏溪沙",
    terminus: "總站",
    trainsDir: (u, d) => `▲ ${u} · ▼ ${d} 班`,
    stations: (n) => `${n}/27 站`,
    updated: (s) => (s < 60 ? `${s} 秒前更新` : `${Math.floor(s / 60)} 分鐘前更新`),
    loading: "讀取中…",
    feedDown: (r, why) => `暫時連唔到港鐵班次資料${why ? `（${why}）` : ""}，${r} 秒後自動重試`,
    feedWhy: { timeout: "逾時", network: "網絡錯誤，如用緊 VPN／代理，請將 data.gov.hk 設為直連", data: "資料無法讀取", app: "程式錯誤" },
    mtrPaused: (r) => `港鐵暫停提供實時班次，${r} 秒後再試`,
    mtrNotice: "港鐵通告",
    mtrNoticeNone: "港鐵暫停提供實時班次資料",
    noticeMore: "詳情",
    stale: (a, r) => `資料延遲（${a < 60 ? `${a} 秒` : `${Math.floor(a / 60)} 分鐘`}前），列車按行車模型推算・${r} 秒後重試`,
    offline: "網絡離線，恢復後自動更新",
    due: "即將",
    delayNote: "港鐵報告有列車延誤，列車位置以黃色外框標示",
    notice: "服務提示",
    running: (a, b) => `行駛中 ${a} → ${b}`,
    dwelling: (a) => `${a} 停站中`,
    waiting: (a) => `${a} 即將開出`,
    arrived: (a) => `已抵達 ${a}`,
    source: "資料來源：港鐵 Next Train API（data.gov.hk）",
    // ODbL attribution for the OSM-derived station distances in data/tml-track.json.
    osmCredit: "站間距離來自 © OpenStreetMap 貢獻者",
    osmLicense: "ODbL 1.0",
    osmLicenseUrl: "https://www.openstreetmap.org/copyright",
    // The full third-party notices (MIT + ODbL) live in NOTICE.md, which also
    // ships with the site. The link points at the repository copy because a
    // served .md downloads in Safari and Chrome instead of rendering.
    noticeLabel: "NOTICE",
    noticeUrl: "https://github.com/iceninye/mtr-traffic/blob/main/NOTICE.md",
    // ------------------------------------------------------------- weather
    // The line under the clock (assets/weather.js): today's Observatory
    // figures when its public feed carries today, else the hourly current
    // report, else the date alone. Attribution: NOTICE.md section 8.
    wxBadge: (psr) => `降雨 ${psr}`,
    wxSrcFnd: "天氣資料：香港天文台公開數據（今日）",
    wxSrcNow: "天氣資料：香港天文台公開數據（當前觀測）",
    wxSrcOff: "暫時連唔到天文台，只顯示日期",
    disclaimer: "⚠免責聲明：列車位置為演算法推算之模擬數據，資料僅供參考，本站概不承擔任何責任。",
    gapTag: (sec) => `班距 +${sec}s`,
    // Day of week in Hong Kong; index = Date#getUTCDay of the HKT calendar day.
    weekday: ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"],
    peak: "繁忙",
    offPeak: "非繁忙",
    headway: (m) => `班距約 ${m} 分`,
    headwayNote: "由港鐵公開到站資料實時計算：各站相鄰班次到站時間差的中位數",
    offService: "非服務時間",
    lastTrains: "尾班車時段",
    colUp: "往屯門",
    colDown: "往烏溪沙",
    // ------------------------------------------------- picking one train
    // Tapping a train swaps both countdown columns for that train's own clock
    // times. No train number is ever shown: MTR's running numbers are internal,
    // so a selection is identified by direction, destination and position.
    pickHint: "撳任何一架列車，兩欄即刻切換做佢嘅全綫到站時間",
    pickTitle: "已選列車 · 全綫到站時間",
    pickExit: "返回全綫 ×",
    pickGone: "該列車已離開服務，返回全綫視圖",
    pickTo: (dest) => `往 ${dest}`,
    pickShort: (dest) => `終到 ${dest} · 短程車`,
    // Drawn under a short trip's last valid arrival time in the picked view.
    shortTag: "短程車",
    pickPast: (n, total) => `已過 ${n}/${total} 站`,
    noReturn: "不設下程",
    nextLegLabel: "下程",
    srcBoard: "下程錨定港鐵實時班次",
    srcCadence: "下程按該月台實測班距推算",
    srcModel: "下程按行車模型推算",
    tilde: (hhmm) => `~${hhmm}`,
    tildeNote: "~＝按公開資料推算，非港鐵公佈時間",
    dueSeen: "實測",
    dueBoard: "港鐵",
    dueModel: "推算",
    // Station colours come from the Chinese Wikipedia infobox template; the
    // full terms (CC BY-SA 4.0) are in NOTICE.md section 5.
    wikiCredit: "車站顏色來自 維基百科（CC BY-SA 4.0）",
    wikiCreditUrl: "https://zh.wikipedia.org/wiki/Template:%E6%B8%AF%E9%90%B5%E8%BB%8A%E7%AB%99%E9%A1%8F%E8%89%B2",
    // Rough OSM track distance only; the layout still uses the exact figure.
    hopLabel: (km) => `~${Math.max(1, Math.round(km))} km`,
    // ------------------------------------------------- theme & quick jump
    themeDay: "日間",
    themeNight: "夜間",
    themeToDay: "切換至日間淺色模式",
    themeToNight: "切換至夜間深色模式",
    jumpPlaceholder: "快速跳站…",
    jumpLabel: "快速跳至車站並開啟車站資訊",
    // ---------------------------------------------------------- station card
    // Tapping a station row opens this panel. Everything in it is public:
    // the board for that station, the barrier-free snapshot and MTR's own
    // published PDFs.
    cardClose: "關閉車站資訊",
    cardRowLabel: (tc, en) => `${tc}（${en}）車站資訊`,
    cardNavLabel: "相鄰車站切換",
    cardPrev: (st) => `‹ ${st}`,
    cardNext: (st) => `${st} ›`,
    cardPrevLabel: (st) => `上一站：${st}`,
    cardNextLabel: (st) => `下一站：${st}`,
    cardInterchange: "可轉乘",
    lineNames: {
      LR: "輕鐵",
      TWL: "荃灣綫",
      TCL: "東涌綫",
      HSR: "高速鐵路",
      EAL: "東鐵綫",
      KTL: "觀塘綫",
    },
    xferNotes: {
      AUS: "行人通道往香港西九龍站",
      ETS: "行人隧道往尖沙咀站",
    },
    cardLightRail: "輕鐵路綫",
    cardMtrBus: "港鐵接駁巴士",
    cardMtrBusCount: (n) => `${n} 條路綫`,
    cardTrainsTitle: "近期班次",
    cardTrainsNone: "暫無班次資料",
    cardTo: (dest) => `往 ${dest}`,
    cardMinutes: (n) => `${n} 分`,
    // --------------------------------------------------- journey & fare card
    cardFareTitle: "車程與車費",
    cardFareTo: "前往",
    cardFareDestLabel: "選擇目的地車站",
    cardFareStops: (n) => `${n} 個站`,
    cardFareDist: (km) => `約 ${km.toFixed(1)} km`,
    cardFareTime: (m) => `預計約 ${m} 分鐘`,
    cardFareOctopus: "八達通",
    cardFareSingle: "單程票",
    cardFareAdult: "成人",
    cardFareStudent: "學生",
    cardFareChild: "小童",
    cardFareJoyYou: "樂悠咭 60+",
    cardFareElderlyPwd: "長者／殘疾",
    cardFareConcession: "小童／長者",
    cardFareDollar: (v) => `$${Number(v).toFixed(1)}`,
    cardFareNote: "票價取自 data.gov.hk 公開票價表；車程按公開軌距與實時行車模型估算",
    cardFacilities: "無障礙設施",
    cardFacilitiesNone: "暫無設施資料",
    cardSnapshot: (date) => `公開資料快照：${date}（data.gov.hk）`,
    // ---------------------------------------------------------- exits
    // Exit letters, coordinates and names are OpenStreetMap; the letters MTR
    // lists without an OSM node are shown without coordinates. The badges are
    // only what MTR's own barrier-free data names for that exit, so an exit
    // with no badge says nothing either way.
    cardExitsTitle: "出口與周邊地標",
    cardExitLabel: (id) => `出口 ${id}`,
    cardExitsNone: "暫無出口資料",
    cardExitsFilterLabel: "搜尋出口或地標",
    cardExitsFilterPlaceholder: "搜尋大廈、屋苑、街道、地標…",
    cardExitsFilterNone: "沒有相符的出口或地標",
    cardExitLandmarksNone: "附近沒有已配對的地標",
    cardExitNoCoord: "港鐵公開資料列出此出口，暫無座標",
    cardExitNote: "僅標示港鐵公開資料有列明出口編號之無障礙設施",
    cardDist: (m) => `約 ${m}m`,
    cardLandmarkCat: {
      building: "大廈",
      site: "地點",
      street: "街道",
      transport: "交通",
    },
    cardBadge: {
      lift: "升降機",
      ramp: "斜道",
      "wheelchair-platform": "輪椅升降台",
      "vertical-platform": "垂直升降台",
      "wheelchair-aid": "輪椅輔助車",
      level: "同一層",
    },
    cardPaidLift: "付費區內設有升降機",
    // -------------------------------------------------------- documents
    // Cards, not bare links: no image is fetched and no MTR file is
    // redistributed, the card only points at MTR's own PDF.
    cardDocsTitle: "港鐵公開檔案",
    cardPdfLayout: "車站內部佈局圖",
    cardPdfMap: "車站周邊地圖",
    cardPdfBadge: "PDF",
    cardPdfLayoutEn: "Station layout (English)",
    cardPdfMapEn: "Surroundings map (English)",
    cardServices: "港鐵服務及設施",
    cardDataGov: "設施資料來源（data.gov.hk）",
    // ---------------------------------------------------------- sources
    cardSourceLandsd: "地圖資料由地政總署提供",
    cardSourceOsm: "出口資料來自 OpenStreetMap",
    cardSourceOpenData: "票價、輕鐵及接駁巴士資料來自 data.gov.hk",
    // Footer line for the barrier-free snapshot (NOTICE.md section 6).
    footFacilities: "車站資料來自 data.gov.hk",
    footFacilitiesUrl: "https://data.gov.hk/tc-data/dataset/b1c7f064-21e1-4229-984d-f59a9bfeedf5",
  },
}
