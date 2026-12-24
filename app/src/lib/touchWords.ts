// On a phone or tablet the texts say "Tap" and "Press and hold" instead of
// "Click" and "Right-click". They are the desktop's texts with those words
// swapped, so no language keeps a second copy: a text shown on a touch screen
// is listed in TOUCH_KEYS, and touchWords.test.ts fails when one of them still
// mentions a click. Tooltips of buttons are left out, they never show there;
// those of the map's markers do.
import type { LangCode } from "./language";

/** Texts that show on a touch screen and tell the user to click. */
export const TOUCH_KEYS = [
  "plan.hint",
  "planList.emptyText",
  "mapDraw.waypoint",
  "mapDraw.waypointFirst",
  "mapDraw.newPointsHelp",
  "mapDraw.landing",
  "mapDraw.delivery",
  "mapDraw.fence",
  "mapDraw.rally",
  "mapDraw.first.grid",
  "mapDraw.first.corridor",
  "mapDraw.first.structure",
  "mapDraw.first.moreArea",
  "mapDraw.first.noFly",
  "mapDraw.first.keepInArea",
  "mapDraw.first.keepInCircle",
  "mapDraw.first.keepOutArea",
  "mapDraw.first.keepOutCircle",
  "mapDraw.area.next",
  "mapDraw.area.last",
  "mapDraw.line.next",
  "mapDraw.line.last",
  "mapDraw.circle.last",
  "mapMenu.measureClick",
  "geofence.editHint",
  "geofence.emptyRally",
  "survey.mapHelp.grid",
  "survey.mapHelp.corridor",
  "survey.mapHelp.gridAreas",
  "delivery.mapHelp",
  "gadget.btn.empty",
  "gadgetGroup.emptyHint",
  "video.hiddenHintBody",
  "silence.none",
  "hudEdit.empty",
  "params.resetConfirm",
  "setup.compass.prio.rebootConfirm",
  "setup.px4.act.testHelp",
  "tools.vehicle.confirm",
  "flight.resetConfirm",
  "frameReboot.confirm",
  "pageInfo.rebootConfirm",
  "plane.vtol.yesConfirm",
  "plane.vtol.offConfirm",
  "plane.servos.confirm",
  "logbook.confirmDelete",
  "missionLibrary.exists",
  "missionLibrary.replacePlan",
  "messages.settingsPane.testText",
  "joystick.map.hint",
  "review.measure.first",
  "review.measure.second",
  "survey.map.vertex",
  "survey.map.add",
  "survey.map.holeVertex",
  "geofence.cornerHint",
  "delivery.map.markerEdit",
  "adsb.clickForDetails",
] as const;

/** What to swap, in this order. A swap written in lower case also does the word at the start of a sentence. */
const SWAPS: Record<LangCode, [from: string, to: string][]> = {
  en: [["right-click", "press and hold"], ["click", "tap"]],
  ar: [["انقر بالزر الأيمن", "اضغط مطولاً"], ["نقر أيمن", "ضغط مطوّل"]],
  cs: [
    ["pravým tlačítkem na roh", "dlouhým stisknutím rohu"],
    ["pravým kliknutím na roh", "dlouhým stisknutím rohu"],
    ["pravým klikem na bod", "dlouhým stisknutím bodu"],
    ["pravým kliknutím na vyskakovací okno nebo řádek", "dlouhým stisknutím vyskakovacího okna nebo řádku"],
    ["pravým klikem", "dlouhým stisknutím"],
    ["pravým tlačítkem", "dlouhým stisknutím"],
    ["dvojklikem", "dvojím klepnutím"],
    ["klikn", "klepn"],
  ],
  da: [["højreklik", "tryk længe"], ["klik", "tryk"]],
  de: [[", Rechtsklick", ", langes Drücken"], ["; Rechtsklick", "; langes Drücken"], ["rechtsklick", "langes Drücken"], ["klick", "tipp"]],
  el: [
    ["δεξί κλικ", "πατήστε παρατεταμένα"],
    ["διπλό κλικ", "πατήστε δύο φορές"],
    ["κάντε ξανά κλικ", "πατήστε ξανά"],
    ["κάντε κλικ", "πατήστε"],
    ["κλικ", "πατήστε"],
  ],
  es: [
    ["haz clic derecho en", "mantén el dedo en"],
    ["clic derecho en", "mantén el dedo en"],
    ["clic derecho", "mantén pulsado"],
    ["haz doble clic en", "toca dos veces"],
    [" o en la primera para", " o la primera para"],
    ["haz clic en", "toca"],
    ["haga clic en", "toque"],
    ["haz clic", "toca"],
    ["haga clic", "toque"],
    ["clic para", "toca para"],
  ],
  fi: [
    ["napsauta kulmaa hiiren oikealla", "paina kulmaa pitkään"],
    ["napsauta pistettä hiiren oikealla", "paina pistettä pitkään"],
    ["napsauttamalla sitä hiiren oikealla", "painamalla sitä pitkään"],
    ["napsauttamalla hiiren oikealla", "painamalla pitkään"],
    ["napsauta hiiren oikealla", "paina pitkään"],
    ["oikea napsautus", "pitkä painallus"],
    ["klikkaamalla", "napauttamalla"],
    ["klikkaa kohta,", "napauta kohtaa,"],
    ["klikkaa", "napauta"],
    ["napsaut", "napaut"],
  ],
  fil: [
    ["i-right-click ang", "pindutin nang matagal ang"],
    ["i-right-click para", "pindutin nang matagal para"],
    ["right-click para", "pindutin nang matagal para"],
    ["click", "tap"],
  ],
  fr: [["clic droit", "appui long"], ["double-cliquez", "appuyez deux fois"], ["clique", "appuye"]],
  he: [["לחצו ימנית", "לחצו לחיצה ארוכה"], ["לחיצה ימנית", "לחיצה ארוכה"]],
  hi: [
    ["उस पर राइट-क्लिक करें", "उसे दबाकर रखें"],
    ["पंक्ति पर राइट-क्लिक करें", "पंक्ति को दबाकर रखें"],
    ["राइट-क्लिक करें", "दबाकर रखें"],
    ["क्लिक", "टैप"],
  ],
  hu: [["jobb kattint", "hosszú koppint"], ["jobb klikk", "hosszú koppintás"], ["kattint", "koppint"]],
  id: [["klik kanan", "tekan lama"], ["klik", "ketuk"]],
  it: [
    ["clic destro", "tieni premuto"],
    ["fai doppio clic sull'", "tocca due volte l'"],
    ["fai clic", "clicca"],
    ["clicca sulla ", "tocca la "],
    ["clicca sull'", "tocca l'"],
    ["clicca sul ", "tocca il "],
    ["clicca su ", "tocca "],
    ["clicca", "tocca"],
  ],
  ja: [["右クリック", "長押し"], ["クリック", "タップ"]],
  ko: [["우클릭하면", "길게 누르면"], ["우클릭하여", "길게 눌러"], ["더블클릭", "두 번 탭"], ["클릭", "탭"]],
  ms: [["klik kanan", "tekan lama"], ["klik", "ketik"]],
  nb: [["høyreklikk", "hold inne"], ["klikk", "trykk"]],
  nl: [
    ["klik met de rechtermuisknop", "druk lang"],
    ["klik rechts", "druk lang"],
    ["rechtermuisknop om", "lang drukken om"],
    ["rechtsklikken", "lang drukken"],
    ["rechtsklik", "druk lang"],
    ["klik", "tik"],
  ],
  pl: [
    ["prawy przycisk na wierzchołku", "przytrzymanie wierzchołka"],
    ["kliknij prawym przyciskiem", "przytrzymaj"],
    ["kliknij prawym,", "przytrzymaj,"],
    ["prawy przycisk,", "przytrzymaj,"],
    ["kliknij", "stuknij"],
  ],
  pt: [["clique com o botão direito", "toque e segure"], ["clique direito", "toque e segure"], ["cliques", "toques"], ["clique", "toque"]],
  ro: [
    ["faceți clic dreapta", "apăsați lung"],
    ["fă clic dreapta", "apasă lung"],
    ["dă clic dreapta", "apasă lung"],
    ["dă dublu clic", "apasă de două ori"],
    ["faceți clic", "apăsați"],
    ["fă clic", "apasă"],
    ["dă clic", "apasă"],
    ["click", "apasă"],
    ["clic pentru", "apasă pentru"],
  ],
  ru: [
    ["правый клик, чтобы", "удерживайте, чтобы"],
    ["правый клик —", "удержание —"],
    ["правый щелчок", "удержание"],
    ["правый клик по вершине", "долгое нажатие на вершину"],
    ["правый клик по углу", "долгое нажатие на угол"],
    ["правый клик по точке", "долгое нажатие на точку"],
    ["щёлкните правой кнопкой", "нажмите и удерживайте"],
    ["щёлкните по карте", "нажмите на карту"],
    ["щёлкните по точке", "нажмите на точку"],
    ["щёлкните по геозоне", "нажмите на геозону"],
    ["щёлкните по краю", "нажмите на край"],
    ["щёлкните по нему", "нажмите на него"],
    ["щёлкните в центр", "нажмите на центр"],
    ["щёлкните, ", "нажмите, "],
    ["щёлкните ещё", "нажмите ещё"],
    ["щёлкните", "нажмите на"],
  ],
  sv: [["högerklicka", "tryck länge"], ["klicka", "tryck"]],
  th: [["คลิกขวา", "แตะค้าง"], ["ดับเบิลคลิก", "แตะสองครั้งที่"], ["คลิก", "แตะ"]],
  tr: [
    ["üzerine sağ tıklayın", "üzerinde basılı tutun"],
    ["sağ tıklayın", "basılı tutun"],
    ["sağ tıklayarak", "basılı tutarak"],
    ["veya tıklayın", "veya ona dokunun"],
    ["tıklayın", "dokunun"],
    ["tıkla", "dokun"],
  ],
  uk: [
    ["клацніть правою кнопкою на спливаюче вікно або рядок", "утримуйте палець на спливаючому вікні або рядку"],
    ["клацніть правою кнопкою", "утримуйте палець"],
    ["клацніть", "натисніть"],
  ],
  vi: [["nhấp chuột phải", "nhấn giữ"], ["nhấn chuột phải", "nhấn giữ"], ["nhấp", "nhấn"]],
  "zh-Hans": [["右键点击", "长按"], ["右键单击", "长按"], ["右键", "长按"]],
  "zh-Hant": [["右鍵點擊", "長按"], ["在彈出視窗或「訊息」中的列上按右鍵", "長按彈出視窗或「訊息」中的列"], ["右鍵", "長按"]],
  sk: [
    ["kliknutím pravým tlačidlom", "dlhým stlačením"],
    ["pravým kliknutím na roh", "dlhým stlačením rohu"],
    ["pravým kliknutím na bod", "dlhým stlačením bodu"],
    ["pravým kliknutím na vyskakovacie okno alebo riadok", "dlhým stlačením vyskakovacieho okna alebo riadka"],
    ["pravým kliknutím", "dlhým stlačením"],
    ["klikn", "ťukn"],
  ],
  bg: [
    ["щракнете с десния бутон върху", "задръжте"],
    ["щракнете с десния бутон", "задръжте"],
    ["щракнете с десен бутон", "задръжте"],
    ["щракнете на картата", "докоснете картата"],
    ["щракнете върху", "докоснете"],
    ["кликнете върху", "докоснете"],
    ["щракнете", "докоснете"],
    ["кликнете", "докоснете"],
  ],
  hr: [["desni klik", "dugi pritisak"], ["desno kliknite", "dugo pritisnite"], ["kliknite na ", "dodirnite "], ["kliknite", "dodirnite"]],
  "sr-Latn": [["desni klik", "dug pritisak"], ["kliknite na ", "dodirnite "], ["kliknite", "dodirnite"]],
  lt: [
    ["dešiniuoju pelės klavišu spustelėkite", "palaikykite paspaudę"],
    ["dešiniuoju pelės klavišu", "ilgu paspaudimu"],
    ["spustelėkite", "palieskite"],
  ],
};

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** `text` in language `code` for a touch screen. */
export function touchText(code: LangCode, text: string): string {
  return SWAPS[code].reduce((s, [from, to]) => s.replaceAll(from, to).replaceAll(capital(from), capital(to)), text);
}

type Tree = { [key: string]: unknown };

/** The translation `tree` with the texts of TOUCH_KEYS worded for a touch screen. The tree given is left as it is. */
export function forTouch(code: LangCode, tree: Tree): Tree {
  const swap = (node: Tree, path: string[]): Tree => {
    const [key, ...rest] = path;
    const at = node[key];
    if (rest.length && at && typeof at === "object") return { ...node, [key]: swap(at as Tree, rest) };
    return !rest.length && typeof at === "string" ? { ...node, [key]: touchText(code, at) } : node;
  };
  return TOUCH_KEYS.reduce((t, key) => swap(t, key.split(".")), tree);
}
