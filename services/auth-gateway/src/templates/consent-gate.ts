import type { LegalUrls, ThemeConfig } from '@saas-stack/shared';
import type { ConsentDocument } from '@saas-stack/shared';
import { DEFAULT_CONSENT_KEY, consentFormValue } from '@saas-stack/shared';
import { legalFooter } from './account-selector.js';
import { LOGO_CSS, appStylesheet, bodyOpenTag, htmlOpenTag, logoCircle, logoFallbackScript } from './app-branding.js';
import type { GatewayPage } from './app-branding.js';

/**
 * The consent gate, and the two pages that end it.
 *
 * Server-rendered by the stack, themed from the app's own theme, in the same
 * twenty-two locales as `account-selector.ts` — which is the proof that this
 * works here. If an app had to render any of this the feature would have
 * failed its purpose, so nothing below is an API an app calls: it is a page
 * the sign-in path serves.
 */

type Strings = Record<string, Record<string, string>>;

const LOCALES = [
  'en', 'de', 'fr', 'it', 'es', 'pt-BR', 'nl', 'da', 'no', 'sv', 'pl',
  'ru', 'ko', 'ja', 'zh-CN', 'tr', 'vi', 'el', 'cs', 'sk', 'hu', 'ro',
] as const;

const strings: Strings = {
  beforeYouContinue: {
    en: 'Before you continue', de: 'Bevor es weitergeht', fr: 'Avant de continuer',
    it: 'Prima di continuare', es: 'Antes de continuar', 'pt-BR': 'Antes de continuar',
    nl: 'Voordat u verdergaat', da: 'Før du fortsætter', no: 'Før du fortsetter',
    sv: 'Innan du fortsätter', pl: 'Zanim przejdziesz dalej', ru: 'Прежде чем продолжить',
    ko: '계속하기 전에', ja: '続行する前に', 'zh-CN': '继续之前', tr: 'Devam etmeden önce',
    vi: 'Trước khi tiếp tục', el: 'Πριν συνεχίσετε', cs: 'Než budete pokračovat',
    sk: 'Než budete pokračovať', hu: 'Mielőtt folytatná', ro: 'Înainte de a continua',
  },
  registrationClosed: {
    en: 'Registration is currently closed for this application.', de: 'Die Registrierung für diese Anwendung ist derzeit geschlossen.',
    fr: 'Les inscriptions pour cette application sont actuellement fermées.', it: 'Le registrazioni per questa applicazione sono attualmente chiuse.',
    es: 'El registro para esta aplicación está cerrado actualmente.', 'pt-BR': 'O cadastro para este aplicativo está fechado no momento.',
    nl: 'Registratie voor deze toepassing is momenteel gesloten.', da: 'Registrering til denne applikation er lukket i øjeblikket.',
    no: 'Registrering for denne applikasjonen er stengt for øyeblikket.', sv: 'Registrering för den här applikationen är stängd för tillfället.',
    pl: 'Rejestracja w tej aplikacji jest obecnie zamknięta.', ru: 'Регистрация в этом приложении сейчас закрыта.',
    ko: '현재 이 애플리케이션의 가입이 중단되었습니다.', ja: 'このアプリケーションの登録は現在受け付けていません。',
    'zh-CN': '此应用当前已关闭注册。', tr: 'Bu uygulama için kayıt şu anda kapalı.',
    vi: 'Việc đăng ký cho ứng dụng này hiện đang đóng.', el: 'Οι εγγραφές για αυτήν την εφαρμογή είναι προς το παρόν κλειστές.',
    cs: 'Registrace do této aplikace je momentálně uzavřena.', sk: 'Registrácia do tejto aplikácie je momentálne uzavretá.',
    hu: 'A regisztráció ehhez az alkalmazáshoz jelenleg zárva van.', ro: 'Înregistrarea pentru această aplicație este momentan închisă.',
  },
  toContinueTo: {
    en: 'to continue to', de: 'um fortzufahren mit', fr: 'pour continuer vers',
    it: 'per continuare su', es: 'para continuar a', 'pt-BR': 'para continuar em',
    nl: 'om door te gaan naar', da: 'for at fortsætte til', no: 'for å fortsette til',
    sv: 'för att fortsätta till', pl: 'aby kontynuować do', ru: 'чтобы продолжить в',
    ko: '계속하려면', ja: 'に続行', 'zh-CN': '以继续使用', tr: 'devam etmek için',
    vi: 'để tiếp tục đến', el: 'για να συνεχίσετε στο', cs: 'pro pokračování na',
    sk: 'pre pokračovanie na', hu: 'a folytatáshoz', ro: 'pentru a continua la',
  },
  agreeTo: {
    en: 'I have read and agree to the', de: 'Ich habe gelesen und stimme zu:',
    fr: "J'ai lu et j'accepte les", it: 'Ho letto e accetto', es: 'He leído y acepto los',
    'pt-BR': 'Li e concordo com os', nl: 'Ik heb gelezen en ga akkoord met de',
    da: 'Jeg har læst og accepterer', no: 'Jeg har lest og godtar',
    sv: 'Jag har läst och godkänner', pl: 'Przeczytałem/am i akceptuję',
    ru: 'Я прочитал(а) и принимаю', ko: '다음을 읽고 동의합니다:', ja: '次を読み、同意します:',
    'zh-CN': '我已阅读并同意', tr: 'Okudum ve kabul ediyorum:', vi: 'Tôi đã đọc và đồng ý với',
    el: 'Έχω διαβάσει και αποδέχομαι', cs: 'Přečetl(a) jsem si a souhlasím s',
    sk: 'Prečítal(a) som si a súhlasím s', hu: 'Elolvastam és elfogadom:',
    ro: 'Am citit și accept',
  },
  // The heading prefixes the OPERATOR'S name (`documentTitle`), so these say
  // "platform terms" and nothing more. They used to carry one operator's
  // brand in every locale, which on any other operator's stack named the
  // wrong company on the page where users accept its terms.
  platformTerms: {
    en: 'platform terms', de: 'Plattform-Nutzungsbedingungen',
    fr: 'conditions de la plateforme', it: 'i termini della piattaforma',
    es: 'términos de la plataforma', 'pt-BR': 'termos da plataforma',
    nl: 'platformvoorwaarden', da: 'platformsvilkår',
    no: 'plattformvilkår', sv: 'plattformsvillkor',
    pl: 'warunki platformy', ru: 'условия платформы',
    ko: '플랫폼 약관', ja: 'プラットフォーム利用規約',
    'zh-CN': '平台条款', tr: 'platform koşulları',
    vi: 'điều khoản nền tảng', el: 'όροι της πλατφόρμας',
    cs: 'podmínkami platformy', sk: 'podmienkami platformy',
    hu: 'a platform feltételei', ro: 'termenii platformei',
  },
  appTerms: {
    en: 'terms of service', de: 'Nutzungsbedingungen', fr: "conditions d'utilisation",
    it: 'i termini di servizio', es: 'términos del servicio', 'pt-BR': 'termos de serviço',
    nl: 'servicevoorwaarden', da: 'servicevilkår', no: 'tjenestevilkår',
    sv: 'användarvillkor', pl: 'warunki korzystania z usługi', ru: 'условия обслуживания',
    ko: '서비스 약관', ja: 'サービス利用規約', 'zh-CN': '服务条款', tr: 'hizmet koşulları',
    vi: 'điều khoản dịch vụ', el: 'όροι παροχής υπηρεσιών', cs: 'podmínkami služby',
    sk: 'podmienkami služby', hu: 'szolgáltatási feltételei', ro: 'termenii serviciului',
  },
  optional: {
    en: 'Optional', de: 'Optional', fr: 'Facultatif', it: 'Facoltativo', es: 'Opcional',
    'pt-BR': 'Opcional', nl: 'Optioneel', da: 'Valgfrit', no: 'Valgfritt', sv: 'Valfritt',
    pl: 'Opcjonalne', ru: 'Необязательно', ko: '선택 사항', ja: '任意', 'zh-CN': '可选',
    tr: 'İsteğe bağlı', vi: 'Tùy chọn', el: 'Προαιρετικό', cs: 'Volitelné', sk: 'Voliteľné',
    hu: 'Opcionális', ro: 'Opțional',
  },
  optionalNote: {
    en: 'You can continue either way; your answer is recorded.',
    de: 'Sie können so oder so fortfahren; Ihre Antwort wird festgehalten.',
    fr: 'Vous pouvez continuer dans les deux cas ; votre réponse est enregistrée.',
    it: 'Puoi continuare in ogni caso; la tua risposta viene registrata.',
    es: 'Puede continuar en cualquier caso; su respuesta queda registrada.',
    'pt-BR': 'Você pode continuar de qualquer forma; sua resposta é registrada.',
    nl: 'U kunt hoe dan ook doorgaan; uw antwoord wordt vastgelegd.',
    da: 'Du kan fortsætte uanset hvad; dit svar registreres.',
    no: 'Du kan fortsette uansett; svaret ditt registreres.',
    sv: 'Du kan fortsätta oavsett; ditt svar registreras.',
    pl: 'Możesz kontynuować w obu przypadkach; Twoja odpowiedź zostanie zapisana.',
    ru: 'Вы можете продолжить в любом случае; ваш ответ будет записан.',
    ko: '어느 쪽이든 계속할 수 있으며, 선택은 기록됩니다.',
    ja: 'どちらでも続行できます。回答は記録されます。',
    'zh-CN': '两种选择都可继续；您的选择会被记录。',
    tr: 'Her durumda devam edebilirsiniz; yanıtınız kaydedilir.',
    vi: 'Bạn có thể tiếp tục dù chọn cách nào; câu trả lời của bạn được ghi lại.',
    el: 'Μπορείτε να συνεχίσετε είτε έτσι είτε αλλιώς· η απάντησή σας καταγράφεται.',
    cs: 'Pokračovat můžete tak či tak; vaše odpověď se zaznamená.',
    sk: 'Pokračovať môžete tak či tak; vaša odpoveď sa zaznamená.',
    hu: 'Így is, úgy is folytathatja; a válaszát rögzítjük.',
    ro: 'Puteți continua oricum; răspunsul dumneavoastră este înregistrat.',
  },
  readDocument: {
    en: 'Read', de: 'Lesen', fr: 'Lire', it: 'Leggi', es: 'Leer', 'pt-BR': 'Ler',
    nl: 'Lezen', da: 'Læs', no: 'Les', sv: 'Läs', pl: 'Przeczytaj', ru: 'Читать',
    ko: '읽기', ja: '読む', 'zh-CN': '阅读', tr: 'Oku', vi: 'Đọc', el: 'Διαβάστε',
    cs: 'Přečíst', sk: 'Prečítať', hu: 'Elolvasás', ro: 'Citiți',
  },
  version: {
    en: 'Version', de: 'Version', fr: 'Version', it: 'Versione', es: 'Versión',
    'pt-BR': 'Versão', nl: 'Versie', da: 'Version', no: 'Versjon', sv: 'Version',
    pl: 'Wersja', ru: 'Версия', ko: '버전', ja: 'バージョン', 'zh-CN': '版本',
    tr: 'Sürüm', vi: 'Phiên bản', el: 'Έκδοση', cs: 'Verze', sk: 'Verzia',
    hu: 'Verzió', ro: 'Versiunea',
  },
  accept: {
    en: 'Accept and continue', de: 'Akzeptieren und fortfahren', fr: 'Accepter et continuer',
    it: 'Accetta e continua', es: 'Aceptar y continuar', 'pt-BR': 'Aceitar e continuar',
    nl: 'Accepteren en doorgaan', da: 'Accepter og fortsæt', no: 'Godta og fortsett',
    sv: 'Godkänn och fortsätt', pl: 'Akceptuję i kontynuuję', ru: 'Принять и продолжить',
    ko: '동의하고 계속', ja: '同意して続行', 'zh-CN': '接受并继续', tr: 'Kabul et ve devam et',
    vi: 'Chấp nhận và tiếp tục', el: 'Αποδοχή και συνέχεια', cs: 'Přijmout a pokračovat',
    sk: 'Prijať a pokračovať', hu: 'Elfogadom és folytatom', ro: 'Accept și continui',
  },
  decline: {
    en: 'Decline', de: 'Ablehnen', fr: 'Refuser', it: 'Rifiuta', es: 'Rechazar',
    'pt-BR': 'Recusar', nl: 'Weigeren', da: 'Afvis', no: 'Avslå', sv: 'Avböj',
    pl: 'Odrzuć', ru: 'Отклонить', ko: '거부', ja: '拒否', 'zh-CN': '拒绝',
    tr: 'Reddet', vi: 'Từ chối', el: 'Απόρριψη', cs: 'Odmítnout', sk: 'Odmietnuť',
    hu: 'Elutasítom', ro: 'Refuz',
  },
  mustAgree: {
    en: 'Tick every required box to continue, or decline.',
    de: 'Bitte alle erforderlichen Punkte bestätigen oder ablehnen.',
    fr: 'Cochez chaque case obligatoire pour continuer, ou refusez.',
    it: 'Seleziona ogni casella obbligatoria per continuare, oppure rifiuta.',
    es: 'Marque todas las casillas obligatorias para continuar, o rechace.',
    'pt-BR': 'Marque todas as caixas obrigatórias para continuar, ou recuse.',
    nl: 'Vink alle verplichte vakjes aan om door te gaan, of weiger.',
    da: 'Sæt kryds ved alle påkrævede felter for at fortsætte, eller afvis.',
    no: 'Kryss av for alle påkrevde felt for å fortsette, eller avslå.',
    sv: 'Kryssa i alla obligatoriska rutor för att fortsätta, eller avböj.',
    pl: 'Zaznacz wszystkie wymagane pola, aby kontynuować, albo odrzuć.',
    ru: 'Отметьте все обязательные пункты, чтобы продолжить, или отклоните.',
    ko: '계속하려면 필수 항목을 모두 선택하거나 거부하세요.',
    ja: '続行するには必須項目をすべてチェックするか、拒否してください。',
    'zh-CN': '勾选全部必选项以继续，或选择拒绝。',
    tr: 'Devam etmek için zorunlu alanların hepsini işaretleyin veya reddedin.',
    vi: 'Đánh dấu tất cả mục bắt buộc để tiếp tục, hoặc từ chối.',
    el: 'Επιλέξτε όλα τα υποχρεωτικά πεδία για να συνεχίσετε, ή απορρίψτε.',
    cs: 'Zaškrtněte všechna povinná pole pro pokračování, nebo odmítněte.',
    sk: 'Zaškrtnite všetky povinné polia pre pokračovanie, alebo odmietnite.',
    hu: 'Jelölje be az összes kötelező mezőt a folytatáshoz, vagy utasítsa el.',
    ro: 'Bifați toate câmpurile obligatorii pentru a continua, sau refuzați.',
  },
  notSignedIn: {
    en: 'You are not signed in', de: 'Sie sind nicht angemeldet',
    fr: 'Vous n’êtes pas connecté', it: 'Non hai effettuato l’accesso',
    es: 'No ha iniciado sesión', 'pt-BR': 'Você não está conectado',
    nl: 'U bent niet aangemeld', da: 'Du er ikke logget ind', no: 'Du er ikke logget inn',
    sv: 'Du är inte inloggad', pl: 'Nie jesteś zalogowany', ru: 'Вы не вошли в систему',
    ko: '로그인되지 않았습니다', ja: 'サインインしていません', 'zh-CN': '您未登录',
    tr: 'Oturum açmadınız', vi: 'Bạn chưa đăng nhập', el: 'Δεν έχετε συνδεθεί',
    cs: 'Nejste přihlášeni', sk: 'Nie ste prihlásení', hu: 'Nincs bejelentkezve',
    ro: 'Nu sunteți autentificat',
  },
  declinedBody: {
    en: 'You declined the terms, so the sign-in was stopped and your session was ended.',
    de: 'Sie haben die Bedingungen abgelehnt; die Anmeldung wurde abgebrochen und die Sitzung beendet.',
    fr: 'Vous avez refusé les conditions : la connexion a été interrompue et votre session fermée.',
    it: 'Hai rifiutato i termini: l’accesso è stato interrotto e la sessione chiusa.',
    es: 'Ha rechazado los términos: el inicio de sesión se detuvo y su sesión finalizó.',
    'pt-BR': 'Você recusou os termos: o login foi interrompido e sua sessão encerrada.',
    nl: 'U hebt de voorwaarden geweigerd; de aanmelding is gestopt en uw sessie beëindigd.',
    da: 'Du afviste vilkårene, så login blev stoppet og din session afsluttet.',
    no: 'Du avslo vilkårene, så innloggingen ble stoppet og økten avsluttet.',
    sv: 'Du avböjde villkoren, så inloggningen stoppades och din session avslutades.',
    pl: 'Odrzuciłeś/aś warunki, więc logowanie przerwano, a sesję zakończono.',
    ru: 'Вы отклонили условия: вход остановлен, сеанс завершён.',
    ko: '약관을 거부하여 로그인이 중단되고 세션이 종료되었습니다.',
    ja: '規約を拒否したため、サインインは中止され、セッションは終了しました。',
    'zh-CN': '您拒绝了条款，登录已停止，会话已结束。',
    tr: 'Koşulları reddettiniz; oturum açma durduruldu ve oturumunuz sonlandırıldı.',
    vi: 'Bạn đã từ chối điều khoản, nên việc đăng nhập đã dừng và phiên đã kết thúc.',
    el: 'Απορρίψατε τους όρους, οπότε η σύνδεση σταμάτησε και η συνεδρία τερματίστηκε.',
    cs: 'Odmítli jste podmínky, přihlášení bylo zastaveno a relace ukončena.',
    sk: 'Odmietli ste podmienky, prihlásenie bolo zastavené a relácia ukončená.',
    hu: 'Elutasította a feltételeket, ezért a bejelentkezés leállt és a munkamenet lezárult.',
    ro: 'Ați refuzat termenii, deci autentificarea a fost oprită și sesiunea încheiată.',
  },
  tryAgain: {
    en: 'Try again', de: 'Erneut versuchen', fr: 'Réessayer', it: 'Riprova',
    es: 'Intentar de nuevo', 'pt-BR': 'Tentar novamente', nl: 'Opnieuw proberen',
    da: 'Prøv igen', no: 'Prøv igjen', sv: 'Försök igen', pl: 'Spróbuj ponownie',
    ru: 'Попробовать снова', ko: '다시 시도', ja: 'もう一度', 'zh-CN': '重试',
    tr: 'Tekrar dene', vi: 'Thử lại', el: 'Δοκιμάστε ξανά', cs: 'Zkusit znovu',
    sk: 'Skúsiť znova', hu: 'Újra', ro: 'Încercați din nou',
  },
  sorry: {
    en: 'This sign-in could not be completed',
    de: 'Diese Anmeldung konnte nicht abgeschlossen werden',
    fr: 'Cette connexion n’a pas pu aboutir',
    it: 'Non è stato possibile completare l’accesso',
    es: 'No se pudo completar el inicio de sesión',
    'pt-BR': 'Não foi possível concluir este login',
    nl: 'Deze aanmelding kon niet worden voltooid',
    da: 'Dette login kunne ikke gennemføres',
    no: 'Denne innloggingen kunne ikke fullføres',
    sv: 'Inloggningen kunde inte slutföras',
    pl: 'Nie udało się dokończyć logowania',
    ru: 'Не удалось завершить вход',
    ko: '로그인을 완료할 수 없습니다',
    ja: 'このサインインを完了できませんでした',
    'zh-CN': '无法完成此次登录',
    tr: 'Bu oturum açma tamamlanamadı',
    vi: 'Không thể hoàn tất đăng nhập này',
    el: 'Η σύνδεση δεν ολοκληρώθηκε',
    cs: 'Přihlášení se nepodařilo dokončit',
    sk: 'Prihlásenie sa nepodarilo dokončiť',
    hu: 'A bejelentkezést nem sikerült befejezni',
    ro: 'Această autentificare nu a putut fi finalizată',
  },
  startAgain: {
    en: 'Please start again from the application.',
    de: 'Bitte starten Sie erneut in der Anwendung.',
    fr: 'Veuillez recommencer depuis l’application.',
    it: 'Riprova dall’applicazione.',
    es: 'Vuelva a empezar desde la aplicación.',
    'pt-BR': 'Comece novamente pelo aplicativo.',
    nl: 'Begin opnieuw vanuit de toepassing.',
    da: 'Start forfra fra programmet.',
    no: 'Start på nytt fra applikasjonen.',
    sv: 'Börja om från applikationen.',
    pl: 'Zacznij ponownie z poziomu aplikacji.',
    ru: 'Начните заново из приложения.',
    ko: '앱에서 다시 시작하세요.',
    ja: 'アプリケーションからやり直してください。',
    'zh-CN': '请从应用重新开始。',
    tr: 'Lütfen uygulamadan yeniden başlayın.',
    vi: 'Vui lòng bắt đầu lại từ ứng dụng.',
    el: 'Ξεκινήστε ξανά από την εφαρμογή.',
    cs: 'Začněte znovu z aplikace.',
    sk: 'Začnite znova z aplikácie.',
    hu: 'Kezdje újra az alkalmazásból.',
    ro: 'Reîncepeți din aplicație.',
  },
  poweredBy: {
    en: 'Powered by', de: 'Bereitgestellt von', fr: 'Propulsé par', it: 'Offerto da',
    es: 'Proporcionado por', 'pt-BR': 'Fornecido por', nl: 'Mogelijk gemaakt door',
    da: 'Drevet af', no: 'Drevet av', sv: 'Drivs av', pl: 'Obsługiwane przez',
    ru: 'Работает на', ko: '제공', ja: '提供', 'zh-CN': '技术支持', tr: 'Altyapı',
    vi: 'Cung cấp bởi', el: 'Με την υποστήριξη', cs: 'Zajišťuje', sk: 'Zabezpečuje',
    hu: 'Üzemelteti', ro: 'Oferit de',
  },
};

export function t(key: string, locale: string): string {
  return strings[key]?.[locale] || strings[key]?.['en'] || key;
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/**
 * The heading for one document: the app's own title, else a sensible default.
 *
 * There is a default for exactly one app document — the one keyed `terms`,
 * whose meaning the stack does know. For any OTHER key the stack has no idea
 * whether it is a processing agreement or a newsletter opt-in, so the fallback
 * names the key rather than inventing a description of a document it has never
 * read. An app declaring anything past `terms` should declare a `title`, and a
 * heading that reads `Acme — dpa` is the visible reminder to.
 */
export function documentTitle(
  doc: ConsentDocument,
  locale: string,
  platformName: string,
  appName: string,
): string {
  const declared = doc.title[locale] ?? doc.title['en'];
  if (declared && declared.trim()) return declared;
  if (doc.scope === 'platform') {
    // The operator's own brand name reads better than a hard-coded one.
    return platformName ? `${platformName} — ${t('platformTerms', locale)}` : t('platformTerms', locale);
  }
  if (doc.key === DEFAULT_CONSENT_KEY) return `${appName} — ${t('appTerms', locale)}`;
  return `${appName} — ${doc.key}`;
}

/** The locales the gate is translated into. Exported so a test can assert it. */
export const CONSENT_GATE_LOCALES = LOCALES;

interface ChromeOptions {
  title: string;
  appName: string;
  theme: ThemeConfig;
  platformName: string;
  locale: string;
  /** The operator's imprint and privacy notice, from BRAND_*_URL. */
  legal: LegalUrls;
  body: string;
  /** Which page this is, for the app's stylesheet (`html[data-ss-page]`). */
  page: GatewayPage;
  /** The per-response CSP nonce of the page's scripts. */
  nonce: string;
}

/**
 * One shell for all three pages, visually the account selector's.
 *
 * The stack ships one look; a consent page that did not match the account
 * selector and the login screen would read as a phishing interstitial, which
 * is the one thing a consent page must never look like.
 */
function chrome(o: ChromeOptions): string {
  const brandBg = escapeHtml(o.theme.backgroundColor || '#1b1f22');
  const brandPrimary = escapeHtml(o.theme.primaryColor || '#ffffff');
  const brandSecondary = escapeHtml(o.theme.secondaryColor || '#ffffff');
  const faviconUrl = o.theme.faviconUrl ? escapeHtml(o.theme.faviconUrl) : '';
  const safeAppName = escapeHtml(o.appName);

  return `<!DOCTYPE html>
${htmlOpenTag(o.locale, o.page)}
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(o.title)} — ${safeAppName}</title>
${faviconUrl ? `<link rel="icon" href="${faviconUrl}">` : ''}
<style>
*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;padding:0;min-height:100vh;background:${brandBg};
font-family:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;font-weight:300;font-size:1rem;
line-height:1.65;color:#fff}
body{display:flex;flex-direction:column;align-items:center;justify-content:center;position:relative}
body::before{content:'';position:fixed;inset:0;background-image:
linear-gradient(to top,rgba(19,21,25,.5),rgba(19,21,25,.5)),
url("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAHklEQVQIW2NkYPj/n4EBBRgZGRkZkAVQBDAMIFMAADqLA3kQbLVLAAAAAElFTkSuQmCC");
background-size:auto,4px 4px;z-index:0;pointer-events:none}
body>*{position:relative;z-index:1}
.container{width:100%;max-width:30rem;padding:2rem 1.5rem;text-align:center}
.logo-wrap{display:flex;flex-direction:column;align-items:center;margin-bottom:1.5rem}
.logo-circle{width:5.5rem;height:5.5rem;border:solid 1px #fff;border-radius:50%;display:flex;
align-items:center;justify-content:center;overflow:hidden}
.logo-circle img{width:60%;height:60%;object-fit:contain}
.logo-line{width:1px;height:.5rem;background:#fff}
.app-name{font-weight:600;font-size:1rem;letter-spacing:.2rem;text-transform:uppercase;color:#fff}
h1{font-weight:300;font-size:1.1rem;color:rgba(255,255,255,.7);margin:0 0 .25rem 0}
.subtitle{font-size:.85rem;color:rgba(255,255,255,.45);margin-bottom:1.75rem}
.doc{display:flex;align-items:flex-start;gap:.75rem;background:rgba(255,255,255,.05);
border:solid 1px rgba(255,255,255,.12);border-radius:8px;padding:1rem 1.15rem;text-align:left;
margin-bottom:.75rem}
.doc input[type=checkbox]{margin:.35rem 0 0 0;width:1.05rem;height:1.05rem;flex-shrink:0;
accent-color:${brandPrimary}}
.doc-body{flex:1;min-width:0}
.doc-title{font-weight:600;font-size:.92rem;color:#fff;word-wrap:break-word}
.doc-meta{font-size:.75rem;color:rgba(255,255,255,.45);margin-top:.2rem}
.doc-meta a{color:${brandSecondary};text-decoration:underline}
.doc-lead{font-size:.8rem;color:rgba(255,255,255,.5)}
.doc-optional{display:inline-block;margin-left:.4rem;padding:.05rem .4rem;border-radius:999px;
border:solid 1px rgba(255,255,255,.25);font-size:.65rem;font-weight:300;text-transform:uppercase;
letter-spacing:.08rem;color:rgba(255,255,255,.6);vertical-align:middle}
.btn{display:block;width:100%;margin-top:1rem;padding:.85rem;border-radius:8px;font-size:.9rem;
font-family:inherit;font-weight:600;cursor:pointer;border:solid 1px transparent}
.btn-accept{background:${brandPrimary};color:${brandBg}}
.btn-accept:hover{filter:brightness(1.1)}
.btn-decline{background:transparent;color:rgba(255,255,255,.6);border-color:rgba(255,255,255,.12);
font-weight:300;margin-top:.6rem}
.btn-decline:hover{color:#fff;border-color:${brandSecondary}}
.btn:focus-visible{outline:2px solid ${brandSecondary};outline-offset:2px}
.link{display:inline-block;margin-top:1.25rem;color:${brandSecondary};font-size:.85rem;
text-decoration:none;border-bottom:solid 1px ${brandSecondary}}
.note{font-size:.85rem;color:rgba(255,255,255,.55);margin:0 0 1rem 0}
.err{display:none;color:#ffb4a2;font-size:.8rem;margin-top:.75rem}
.powered-by{font-size:.7rem;color:rgba(255,255,255,.3);text-transform:uppercase;
letter-spacing:.15rem;margin-top:2.5rem}
.legal-footer{font-size:.75rem;color:rgba(255,255,255,.3);margin-top:1.5rem;padding-top:1rem;
border-top:solid 1px rgba(255,255,255,.08)}
.legal-footer a{color:rgba(255,255,255,.45);text-decoration:none;transition:color .2s}
.legal-footer a:hover{color:#fff}
.legal-sep{margin:0 .5rem;color:rgba(255,255,255,.2)}
@media(max-width:480px){.logo-circle{width:4.5rem;height:4.5rem}.container{padding:1.5rem 1rem}}
${LOGO_CSS}
</style>
${appStylesheet(o.theme)}
</head>
${bodyOpenTag(o.page)}
<div class="container">
  <div class="logo-wrap">
    ${logoCircle(o.theme.logoUrl, o.appName)}
    <div class="logo-line"></div>
    <div class="app-name">${safeAppName}</div>
  </div>
${o.body}
  <div class="powered-by">${t('poweredBy', o.locale)} ${escapeHtml(o.platformName)}</div>
${legalFooter(o.legal, o.locale)}
</div>
${logoFallbackScript(o.nonce)}
</body>
</html>`;
}

export interface ConsentGateData {
  /**
   * Every outstanding document, IN THE ORDER IT IS TO BE SHOWN: the platform's
   * first when it is outstanding, then the app's own in the order the app
   * declared them. This template renders the list it is given and decides no
   * ordering of its own.
   */
  documents: ConsentDocument[];
  appName: string;
  theme: ThemeConfig;
  platformName: string;
  locale: string;
  legal: LegalUrls;
  /** Where the form posts. Carries the single-use flow id. */
  actionUrl: string;
  flowId: string;
  /** Derived from the flow's browser-bound secret; the POST has to carry it back. */
  csrfToken: string;
  /** The per-response CSP nonce the page's one script is allowed by. */
  nonce: string;
}

export function renderConsentGate(data: ConsentGateData): string {
  const { locale } = data;
  const docs = data.documents
    .map((doc, i) => {
      const title = documentTitle(doc, locale, data.platformName, data.appName);
      // One checkbox, one link and one version per document. `data-required`
      // is what the page's script counts and what a reader can see the effect
      // of; the SERVER decides all of it again from the flow it parked, so a
      // hand-written POST that drops the attribute is refused exactly as hard.
      return `  <label class="doc" for="doc${i}">
    <input type="checkbox" id="doc${i}" name="accept" value="${escapeHtml(consentFormValue(doc))}" data-doc${doc.required ? ' data-required' : ''}>
    <span class="doc-body">
      <span class="doc-lead">${t('agreeTo', locale)}</span>
      <span class="doc-title">${escapeHtml(title)}${doc.required ? '' : ` <span class="doc-optional">${t('optional', locale)}</span>`}</span>
      <span class="doc-meta">${t('version', locale)} ${escapeHtml(doc.version)}
        &middot; <a href="${escapeHtml(doc.url)}" target="_blank" rel="noopener noreferrer">${t('readDocument', locale)}</a></span>
${doc.required ? '' : `      <span class="doc-meta">${t('optionalNote', locale)}</span>\n`}    </span>
  </label>`;
    })
    .join('\n');

  const body = `  <h1>${t('beforeYouContinue', locale)}</h1>
  <div class="subtitle">${t('toContinueTo', locale)} ${escapeHtml(data.appName)}</div>
  <form method="POST" action="${escapeHtml(data.actionUrl)}" id="consent-form">
    <input type="hidden" name="flow" value="${escapeHtml(data.flowId)}">
    <input type="hidden" name="csrf" value="${escapeHtml(data.csrfToken)}">
${docs}
    <div class="err" id="consent-error">${t('mustAgree', locale)}</div>
    <button type="submit" name="decision" value="accept" class="btn btn-accept" id="consent-accept">${t('accept', locale)}</button>
    <button type="submit" name="decision" value="decline" class="btn btn-decline" id="consent-decline" formnovalidate>${t('decline', locale)}</button>
  </form>
  <script nonce="${escapeHtml(data.nonce)}">
  (function(){
    // Nicety only. The server counts the ticked boxes against the documents it
    // asked for and refuses the accept regardless of what this does, so a
    // browser with no JavaScript is gated exactly as hard.
    //
    // Only the REQUIRED boxes are counted here. An unticked optional document
    // is not an unfinished form, it is a refusal, and the submit carries it as
    // one.
    var form = document.getElementById('consent-form');
    var err = document.getElementById('consent-error');
    form.addEventListener('submit', function(e){
      if (e.submitter && e.submitter.value === 'decline') return;
      var boxes = form.querySelectorAll('[data-required]');
      for (var i = 0; i < boxes.length; i++) {
        if (!boxes[i].checked) { e.preventDefault(); err.style.display = 'block'; return; }
      }
    });
  })();
  </script>`;

  return chrome({
    title: t('beforeYouContinue', locale),
    appName: data.appName,
    theme: data.theme,
    platformName: data.platformName,
    locale,
    legal: data.legal,
    body,
    page: 'consent',
    nonce: data.nonce,
  });
}

export interface ConsentOutcomeData {
  /** Why the person is turned away, already in their language; the generic 'start again' line otherwise. */
  reason?: string;
  /** What is wrong with the request, in English, for the developer who sent it. */
  detail?: string;
  appName: string;
  theme: ThemeConfig;
  platformName: string;
  locale: string;
  legal: LegalUrls;
  /** Where "try again" sends them. Omitted when there is nowhere safe to send them. */
  retryUrl?: string;
  /** The per-response CSP nonce of the page's one script, the logo fallback. */
  nonce: string;
}

/**
 * The page a declining user lands on when there is no app to return to.
 *
 * The normal decline goes back to the app with `error=access_denied`, which is
 * what Keycloak's own terms page does and what every OIDC library on this
 * stack already handles. This page is the fallback for a flow whose redirect
 * URI is unusable, and it exists so a decline never ends in a blank screen.
 */
export function renderConsentDeclined(data: ConsentOutcomeData): string {
  const { locale } = data;
  const body = `  <h1>${t('notSignedIn', locale)}</h1>
  <p class="note">${t('declinedBody', locale)}</p>
  ${data.retryUrl ? `<a class="link" href="${escapeHtml(data.retryUrl)}">${t('tryAgain', locale)}</a>` : ''}`;
  return chrome({ title: t('notSignedIn', locale), ...data, body, page: 'consent-declined' });
}

/**
 * The page a sign-in ends on when the gate cannot do its job.
 *
 * The gate FAILS CLOSED: a gateway that cannot read the consent records does
 * not know whether consent exists, and a sign-in that proceeds on a guess is
 * the failure this whole feature exists to prevent. So the user sees this
 * rather than the application.
 */
export function renderConsentError(data: ConsentOutcomeData): string {
  const { locale } = data;
  const body = `  <h1>${t('sorry', locale)}</h1>
  <p class="note">${escapeHtml(data.reason ?? t('startAgain', locale))}</p>
  ${data.detail ? `<p class="note" lang="en"><small>${escapeHtml(data.detail)}</small></p>` : ''}
  ${data.retryUrl ? `<a class="link" href="${escapeHtml(data.retryUrl)}">${t('tryAgain', locale)}</a>` : ''}`;
  return chrome({ title: t('sorry', locale), ...data, body, page: 'consent-error' });
}
