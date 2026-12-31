<div align="center">

<img src="./docs/assets/banner-week1.png" alt="Nirvana-OS: جملة واحدة تدخل، وعمل منجز يخرج. سير عمل وكلاء متوازية تلتقي عبر بوابات الجودة." width="100%">

# Nirvana-OS

**عمليات وكلاء جاهزة للتشغيل.** جملة واحدة تدخل. عمل منجز يخرج.

[![GitHub stars](https://img.shields.io/github/stars/gutomec/nirvana-os-engine)](https://github.com/gutomec/nirvana-os-engine/stargazers)
[![version](https://img.shields.io/github/v/release/gutomec/nirvana-os-engine?label=version)](./CHANGELOG.md)
[![CI](https://github.com/gutomec/nirvana-os-engine/actions/workflows/smoke.yml/badge.svg)](https://github.com/gutomec/nirvana-os-engine/actions/workflows/smoke.yml)
[![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)
[![skills.sh](https://skills.sh/b/gutomec/nirvana-os-engine)](https://skills.sh/gutomec/nirvana-os-engine)

**macOS وLinux وWSL**

```bash
curl -fsSL https://gutomec.github.io/nirvana-os-engine/install.sh | bash
```

**Windows (PowerShell)**

```powershell
irm https://gutomec.github.io/nirvana-os-engine/install.ps1 | iex
```

[التوثيق](https://gutomec.github.io/nirvana-os-engine/) · [Packs](https://squads.sh/en/packs) · [التثبيت المصوّر](https://gutomec.github.io/nirvana-os-engine/install.html) · [إصدار بيتا](https://gutomec.github.io/nirvana-os-engine/beta.html) · [Changelog](./CHANGELOG.md)

**اقرأ هذا بلغتك:** [English](./README.md) · [Português](./README.pt-BR.md) · [Español](./README.es.md) · [中文](./README.zh.md) · [हिन्दी](./README.hi.md) · [العربية](./README.ar.md)

</div>

---

## أنت تتحدث إلى وكيلك. ووكيلك يشغّل Nirvana.

أنت تعمل بالفعل مع وكيل في الطرفية: Claude Code أو Codex أو Antigravity أو Pi أو Grok أو غيرها. موجّه واحد يعطي جواباً جيداً واحداً. العمل الحقيقي يتطلب باحثاً وكاتباً ومراجعاً ومشغّلاً، مع سجل يبيّن من فعل ماذا.

يمنح Nirvana-OS وكيلك هذا التنظيم. تطلب بلغة بسيطة، فيستخدم الوكيل Nirvana لاختيار الشركات وsquads وmind-clones المناسبة، وتوزيعها، والتحقق مما يعود منها، وعرض الإيصال عليك. لا تتعلم واجهة جديدة ولا تكتب أوامر في عملك اليومي. الأوامر الواردة أدناه هي المرجع الذي يستخدمه وكيلك، وهي متاحة لك متى أردتها.

## ما هو

Nirvana-OS نظام متعدد الوكلاء، أصيل في Bun ومستقل عن بيئة التشغيل. يعمل فوق الوكيل الذي تستخدمه أصلاً ولا يحل محله أبداً. يتعامل مع ثلاثة أنواع من المحتوى، وكلها مجلدات على جهازك:

| الركيزة | ما هي | أين تعيش |
|---|---|---|
| **الشركات (businesses)** | مؤسسات لها هيكل تنظيمي. الشركة التي يجري توزيعها تعمل كوكيل واحد يؤدي أدوار مقاعدها، ويستخدم squads عبر بطاقاتها، ويستحضر mind-clones | `~/businesses/` |
| **Squads** | فرق وكلاء قابلة للنقل، فيها وكلاء ومهام وسير عمل يتبعها الوكيل الموزَّع منهجاً له | `~/squads/` |
| **Mind-clones** | حمض نووي للشخصية في خمس طبقات، ليفكّر الوكيل ويكتب بمنهج خبير بعينه | `~/businesses/_library/dna/` |

يأتي المحرك بلا محتوى. تنشئ الشركات وsquads والنسخ بطلب ذلك من وكيلك، أو تثبّت حزمة من [squads.sh](https://squads.sh/en/packs).

## التثبيت

يصف هذا الملف README الإصدار 0.19.79، وهو الإصدار **المستقر** الحالي الذي يثبّته الأمر ذو السطر الواحد في أعلى هذه الصفحة. لا حاجة إلى Node. إذا لم يكن [Bun](https://bun.sh) موجوداً، يضعه أيٌّ من المثبّتَين في مجلد المستخدم (`~/.bun`) دون sudo ودون صلاحيات المسؤول ويتابع عمله.

قبل التشغيل:

- **macOS:** لا شيء للتحضير.
- **Windows (PowerShell):** لا شيء للتحضير، ودون صلاحيات المسؤول.
- **Linux (Ubuntu):** `sudo apt update && sudo apt install -y curl unzip`.
- **Windows مع WSL (Ubuntu):** شغّل `wsl --install` في PowerShell مفتوح بصلاحيات المسؤول، وأعد التشغيل، وافتح تطبيق Ubuntu وأنشئ مستخدم Linux الخاص بك. ثم ثبّت `curl` و`unzip` كما في Linux وشغّل أمر `bash` داخل Ubuntu. يجب أن يُثبَّت وكيل الذكاء الاصطناعي لديك (Claude Code أو Codex أو Antigravity) داخل Ubuntu أيضاً، ومكان مشاريعك هو `~` لا `/mnt/c`، فهو بطيء.

ما يغيّره على جهازك:

- المحرك في `~/.nirvana/skills`؛
- الـ skill المسماة `nirvana`، مربوطة بكل بيئة تشغيل وكلاء يعثر عليها: `~/.claude/skills` و`~/.codex/skills` و`~/.gemini/config/skills` (Antigravity) و`~/.pi/agent/skills` و`~/.agents/skills` (OpenClaw)؛
- `nrv` و`nrv-hermes` في `~/.local/bin`، مع سطر PATH واحد في ملف تعريف الصدفة لديك (PATH الخاص بالمستخدم على Windows)؛
- خطافات تدقيق في Claude Code وAntigravity وCodex؛
- مجلدات المحتوى الفارغة `~/squads` و`~/businesses` و`~/businesses/_library/dna`.

إعادة تشغيله آمنة. **أغلق الطرفية وافتح واحدة جديدة** ليصبح `nrv` على PATH لديك، وتحقّق بالأمر `nrv --version`؛ يُظهر `0.19.79`. ثم اطلب من وكيلك: *"تحقق من أن Nirvana-OS مثبّت بشكل صحيح."* فيشغّل `nrv doctor`. رمز الخروج 1 يعني تحذيرات فقط؛ والرمز 2 يسرد ما فشل.

عبر `curl | bash` لا يطرح المثبّت أسئلة. لاختيار ملف أداء عند التثبيت، مرّره إليه: استبدل `bash` في آخر الأمر بـ `bash -s -- --profile=balanced`. يمكنك أيضاً ضبطه لاحقاً بطلب ذلك من وكيلك (انظر [الإعدادات](#الإعدادات)).

الدليل خطوة بخطوة لكل نظام موجود في [موقع التوثيق](https://gutomec.github.io/nirvana-os-engine/install.html)، مع [صفحة لإصدارات بيتا](https://gutomec.github.io/nirvana-os-engine/beta.html)، وفي [INSTALL.md](./INSTALL.md) مع الطرق الأخرى (الـ skill المسماة `nirvana` عبر skills.sh، والتثبيت من نسخة مستنسخة).

## ابدأ مشروعاً

افتح المجلد الذي تريد العمل فيه، وشغّل وكيلك هناك، وقل: *"اضبط هذا المجلد كمشروع Nirvana-OS."* يشغّل الوكيل `nrv init .`، الذي يكتب `.nirvana/project.yaml` وملاحظة قصيرة في `AGENTS.md` الذي يقرؤه كل وكيل مدعوم. تصل المخرجات إلى `outputs/` داخل المشروع.

هذه الملاحظة تُبقي وكيلك يعمل كالمعتاد. فهو لا يستخدم Nirvana إلا حين يستدعي طلبك ذلك:

- تذكره بالاسم ("استخدم Nirvana لـ…"، "عبر nirvana")؛
- تسمّي إحدى شركاتك أو squads أو mind-clones لديك أو تشير إليها ("شركة الإطلاق الخاصة بي"، "squad الكتابة الإعلانية"، "بصوت Hormozi")، بما في ذلك اسم حزمة؛
- تطلب أن يجري العمل، أو جزء منه، على بيئة تشغيل أخرى ("استخدم Codex لمراجعته").

إذا أردت أن ينسّق Nirvana كل المخرجات في مشروع ما، فقل *"نسّق كل شيء في هذا المشروع عبر Nirvana"*. يشغّل الوكيل `nrv init . --orchestrators=always`. افتح جلسة جديدة ليسري التغيير. المشروع المُعَدّ على 0.14 يحتفظ بعقده الكامل إلى أن تشغّل `nrv init .` مرة أخرى، فيستبدله في مكانه بملاحظة الوضع عند الطلب (و`--orchestrators=always` يُبقي العقد الكامل) مع الإبقاء على أسطرك أنت.

بعد ذلك تتحدث إلى وكيلك بلغة طبيعية وهو يستخدم Nirvana-OS. لا تكتب أوامر في عملك اليومي.

## ماذا تطلب من وكيلك

| تقول | يشغّل وكيلك |
|---|---|
| "ما الشركات / squads / mind-clones التي أملكها؟" | `nrv list-businesses`، `nrv list-squads`، `nrv list-clones` |
| "استخدم Nirvana لكتابة نص الإطلاق الإعلاني لـ X." | الـ harness: يختار الشركة، ويكتب موجزاً، `nrv dispatch … --exec` |
| "شغّل هذا عبر squad الكتابة الإعلانية، على Codex." | `nrv dispatch --squad <slug> … --exec --runtime codex` |
| "أوقف ذلك التشغيل." | `nrv run-track stop <run>` |
| "غيّر العنوان الرئيسي فيما سلّمته." | `nrv revise <project> "<change>"` |
| "أرني ما فعله ذلك التشغيل." | `nrv audit-view <project>` |
| "ثبّت تبعيات كل squads لديّ." | `nrv activate --all` |
| "حدّث Nirvana-OS." | `nrv update` |
| "حدّث حزمة Genesis Circle لديّ." | `nrv update genesis-circle` |
| "ضع Nirvana في الوضع الاقتصادي." | `nrv config set execution.profile economy --global` |
| "استخدم مهارة pdf في هذا التشغيل." | `nrv dispatch … --exec --skill pdf` |

الطلبات الأكبر تعمل بالطريقة نفسها:

```text
استخدم Nirvana-OS لإنشاء شركة اسمها podcast-empire تنتج 3 بودكاستات في آن واحد
وتنشرها وتحقق منها الدخل. لكل برنامج تخصصه الخاص، ومقدّم بالذكاء الاصطناعي، وتقويم
تحريري، وقمع مستقل لتحقيق الدخل. نحو 7 موظفين.
```

```text
استخدم Nirvana-OS لتحويل النتاج العام لـ <author> إلى mind-clone كامل بالذكاء الاصطناعي.
```

```text
استخدم Nirvana-OS لإنتاج حزمة إطلاق: بحث سوق، ونص إعلاني لصفحة هبوط،
وتحليل تنافسي مفصّل.
```

ينسّق الوكيل ولا يكتب المُخرَج بنفسه أبداً. كل شركة يختارها تحصل على موجزها الخاص وتشغيلها الخاص، وتعمل بالتوازي حين تكون الأجزاء مستقلة.

<div align="center">
  <img src="./docs/assets/nirvana-promo-en-readme.gif" alt="أمر نثري واحد يدخل، فيتجمّع تكتّل ذكاء اصطناعي كامل ويسلّم" width="100%">
</div>

## بوتاتك وفِرقك

إذا كنت تحتفظ بوكلائك في مستضيف بوتات، فإن Nirvana-OS يعمل هناك أيضاً: [OpenBot](https://github.com/nightly-labs/openbot) من Nightly Labs، و Bot Mode في [Hermes Agent](https://github.com/NousResearch/hermes-agent)، و Orca و OpenMausBot. لا تُعِدّ شيئاً ولا تكتب أي أمر: تطلب من البوت بكلماتك. البوت لك أولاً. يلجأ إلى Nirvana-OS عندما تذكره بالاسم، أو تذكر إحدى شركاتك أو squads أو mind-clones، أو تطلب فريقاً. وأي طلب آخر يجيب عنه كما اعتاد.

| أنت تقول | ما الذي يحدث |
|---|---|
| "كوِّن فريقاً لهذا المشروع من شركاتي." | يختار وكيلك الأدوار ويجهّز وكيلاً لكل دور، كلٌّ مع mind-clone الخاص به، ثم يخبرك بمن في الفريق. في OpenBot وفي Hermes ترى كل واحد منهم يعمل. |
| "جهِّز هذا الفريق كبوتات في Hermes عندي." | Bot واحد لكل عضو، باسمه ودوره في قائمة Hermes. ترسل الطلب إلى المنسّق فيدير المشروع مع الآخرين. |
| "أريد أن أرى هذا الـ squad يعمل كسير عمل هنا." | في OpenBot تصبح خطوات الـ squad سير عمل ينتظر موافقتك قبل تسليم النتيجة. ويمكنك جدولته. |
| "استخدم بوت الصور عندي لصور هذه الصفحة." | الوكيل الذي تتحدث معه، على أي runtime، يسلّم هذا الجزء إلى بوتك في OpenBot أو Hermes ويعيد الملفات. |
| "أريد أن تستخدم كل بوتاتي Nirvana دائماً." | كل بوت يمرّر كل تسليم عبر Nirvana-OS. وعبارة "فقط عندما أطلب" تعيده إلى الوضع الافتراضي. |

أمر واحد يبقى بيدك. وكيل OpenBot لا يجيب الوكلاء الآخرين إلا بعد أن تفعّل له **Local scripts** (Agent settings → Rules → Permissions)؛ ولا يستطيع أي وكيل تفعيله عنك. أما الفريق نفسه فيُنشأ فوراً: ترى من فيه عندما يجهز، وتطلب أي تغيير بعد ذلك.

## مهارات عند الطلب

يمكن لأي تشغيل أن يجلب [Agent Skills](https://agentskills.io/specification) دون تثبيت أي شيء في Claude Code أو Codex أو أي بيئة تشغيل أخرى. تحتفظ بيئة التشغيل لديك بكل الأدوات وخوادم MCP والمهارات التي ثبّتّها فيها، وتُضاف مهارات التشغيل فوقها: تُنسخ لذلك التشغيل فقط، خارج مشروعك، ويقرؤها العامل من مسارها.

يجلب التشغيل المهارات التي تسمّيها (*"استخدم مهارة pdf في هذا التشغيل"*، `--skill <المعرّف أو owner/repo#name>`)، والمهارات التي تذكرها شركته أو مقاعدها أو فريقه تحت `skills:`، ومع الملف `balanced` مهارتين إضافيتين على الأكثر من الكتالوج لما لا تغطيه تلك. ويُبحث عن الاسم غير الموجود في الكتالوج على skills.sh. تدير الأوامر `nrv skill list` و`add` و`search` و`remove` الكتالوج؛ والمرجع الكامل، مع الإعدادات وما يقرؤه التطبيق المضيف، في [docs/skills.md](./docs/skills.md).

## الحزم

الحزم شركات وsquads وmind-clones منتقاة تُباع على [squads.sh](https://squads.sh/en/packs).

**[Genesis Circle](https://squads.sh/pt/nirvana-os)، الحزمة التأسيسية، نفدت.** من اشتراها يواصل تنزيلها وتحديثها. الحزم المعروضة للبيع:

[Starter](https://squads.sh/en/packs/starter) · [Marketing & Growth](https://squads.sh/en/packs/marketing-growth) · [Creative Studio](https://squads.sh/en/packs/creative-studio) · [Web Design](https://squads.sh/en/packs/web-design) · [Motion Design Genius](https://squads.sh/en/packs/motion-design-genius) · [Masterpiece](https://squads.sh/en/packs/masterpiece) · [Creators](https://squads.sh/en/packs/creators) · [Publishing & Knowledge](https://squads.sh/en/packs/publishing-knowledge) · [Research & Intelligence](https://squads.sh/en/packs/research-intelligence) · [Engineering & DevOps](https://squads.sh/en/packs/engineering-devops) · [Game Development](https://squads.sh/en/packs/game-development) · [Legal & Compliance](https://squads.sh/en/packs/legal-compliance) · [Accounting & Consulting](https://squads.sh/en/packs/accounting-consulting) · [Commerce & Backoffice](https://squads.sh/en/packs/commerce-backoffice) · [Fintech & Crypto](https://squads.sh/en/packs/fintech-crypto) · [Health Management](https://squads.sh/en/packs/health-management) · [Education](https://squads.sh/en/packs/education) · [Food & Hospitality](https://squads.sh/en/packs/food-hospitality) · [Real Estate & Construction](https://squads.sh/en/packs/realestate-construction)

في المتجر جديد دائماً: عروض خاطفة تظهر كثيراً، وحزم خاصة تُباع لفترة محدودة. [صفحة الحزم](https://squads.sh/en/packs) تعرض ما هو متاح اليوم.

1. اشترِ الحزمة على squads.sh ونزّل ملف zip الخاص بها من لوحة التحكم.
2. فكّ ضغط الأرشيف كاملاً وافتح طرفية في المجلد الذي يحتوي على `setup.sh`:
   - macOS: انقر نقراً مزدوجاً على ملف zip، واكتب `cd ` (مع المسافة) في Terminal، واسحب المجلد إلى النافذة واضغط Enter؛
   - Windows: انقر بزر الفأرة الأيمن على ملف zip، واختر **Extract All**، وافتح المجلد، وانقر بزر الفأرة الأيمن على مساحة فارغة واختر **Open in Terminal**؛
   - Linux وWSL: `cd ~/Downloads && unzip <file>.zip -d <folder> && cd <folder>`. على WSL، انسخ ملف zip أولاً من `/mnt/c/Users/<user>/Downloads` إلى `~/Downloads`.
3. شغّل الإعداد:
   - macOS وLinux وWSL: `bash setup.sh`
   - Windows: `powershell -ExecutionPolicy Bypass -File setup.ps1`

   يثبّت الإعداد Bun عند الحاجة، ويثبّت المحرك أو يحدّثه، وينسخ المحتوى إلى `~/squads` و`~/businesses` و`~/businesses/_library/dna`، ويعيد بناء الفهارس، ويحفظ ترخيص الحزمة في `~/.nirvana-license/packs/<pack>/`. ولا يستبدل المحرك أبداً بإصدار أقدم، فيبقى الإصدار التجريبي تجريبياً.
4. تحدّث إلى وكيلك: *"استخدم Nirvana لتسرد ما قدّمته لي حزمة Genesis Circle"*، ثم اطلب العمل بتسمية شركة أو squad أو الحزمة.

**تفعيل الـ squads.** تُثبَّت اعتماديات الـ squad عند الطلب في أول مرة يعمل فيها، في بيئته الخاصة ضمن `~/.nirvana/envs/<squad>`. لتجهيزها كلها مسبقاً، اطلب من وكيلك: *"فعّل كل squads الخاصة بي في Nirvana."* فيشغّل `nrv activate --all`، الذي يغطي حزم Node وPython، وبرامج النظام، ومفاتيح API ومتغيرات البيئة، وخوادم MCP، والنماذج. يتلقى الوكيل قائمة الإخفاقات مع الأمر الدقيق الذي يصلح كل واحد منها، ويطلب إذنك قبل أي شيء يستخدم `brew` أو `sudo` أو `winget`، ولأي مفتاح API. أول تشغيل على حزمة كبيرة يستغرق عدة دقائق.

**تحديث حزمة.** اطلب من وكيلك تحديثها، أو شغّل `nrv update <pack-slug>`، مثلاً `nrv update genesis-circle`. المكوّنات التي عدّلتها تُنسخ احتياطياً في `~/.nirvana/backups/packs/<pack>/` قبل أن يستبدلها التحديث. يوضّح `nrv update <pack> --changes` ما غيّره آخر تحديث، ويعيد `--restore <kind>/<component>` نسختك ويحميها من التحديثات التالية. إذا فشل التحديث بخطأ في الترخيص، فنزّل الحزمة مجدداً من squads.sh وشغّل إعدادها مرة أخرى؛ فهذا يجدّد الترخيص أيضاً.

## تحديث المحرك

اطلب من وكيلك تحديث Nirvana-OS، أو شغّل `nrv update`. ينسخ `~/.nirvana/skills` احتياطياً أولاً ويحتفظ بإعداداتك ومحتواك. يذكر `nrv update --check` الإصدار الذي سيثبّته دون أن يغيّر شيئاً.

لا يعيد التحديث المحرك أبداً إلى إصدار أقدم. المحرك المستقر ينتقل فقط إلى إصدار مستقر أحدث، فينتقل محرك 0.14 إلى 0.19.79. والإصدار التجريبي ينتقل إلى أحدث إصدار أكبر، تجريبياً كان أو مستقراً، فيصبح الإصدار التجريبي هو الإصدار المستقر الذي يليه. بعد تحديث المحرك، يفحص `nrv update` أيضاً كل حزمة مثبّتة لها ترخيص ويخبرك حين يتوفر لها إصدار أحدث.

## إصدارات بيتا

إصدارات بيتا هي prereleases على GitHub، والأمر ذو السطر الواحد في الأعلى لا يثبّت أياً منها. يُثبَّت إصدار بيتا بتثبيت ملف tarball الخاص به: استبدل `v<version>` أدناه بوسمه من [قائمة الإصدارات](https://github.com/gutomec/nirvana-os-engine/releases). يبدأ الوسم بالحرف `v`؛ ومن دونه يعيد التنزيل 404.

macOS وLinux وWSL:

```bash
curl -fsSL https://gutomec.github.io/nirvana-os-engine/install.sh | NIRVANA_ENGINE_URL=https://github.com/gutomec/nirvana-os-engine/releases/download/v<version>/nirvana-os-engine.tar.gz bash
```

Windows (PowerShell)، في سطر واحد:

```powershell
$env:NIRVANA_ENGINE_URL='https://github.com/gutomec/nirvana-os-engine/releases/download/v<version>/nirvana-os-engine.tar.gz'; irm https://gutomec.github.io/nirvana-os-engine/install.ps1 | iex
```

بعد ذلك، إن بقيت النافذة مفتوحة، شغّل `Remove-Item Env:NIRVANA_ENGINE_URL`: ما دام المتغير موجوداً، يعيد `nrv update` تثبيت ملف tarball المثبَّت. تستخدم أوامر Windows علامات اقتباس مفردة لأن علامة اقتباس مزدوجة تضيع أثناء اللصق تترك PowerShell منتظراً عند `>>`.

بمجرد أن تكون على إصدار بيتا، يبقيك `nrv update` وكل إعداد حزمة على قناة بيتا: إصدارات بيتا أحدث، ثم الإصدار المستقر الذي يليها.

**العودة إلى الإصدار المستقر.** على Windows، افتح PowerShell جديداً أولاً وشغّل `Remove-Item Env:NIRVANA_ENGINE_URL`؛ ولا بأس بخطأ يقول إنه غير موجود. شغّل الأمر البسيط من أعلى هذه الصفحة. يثبّت أحدث إصدار مستقر فوق إصدار بيتا ويحتفظ بمحتواك وحزمك وإعداداتك. تحقّق من أن `nrv --version` لم يعد يُظهر `beta`، ثم أعد تشغيل `nrv init .` في كل مشروع استخدمته مع إصدار بيتا ([التفاصيل](./INSTALL.md#back-to-stable-from-a-beta)).

## الإعدادات

تتغيّر الإعدادات حين تطلب. يكفي أن تقول *"ضع Nirvana في الوضع الاقتصادي"* أو *"أقصى جودة"* أو *"ما المضبوط حالياً؟"*؛ فيشغّل وكيلك `nrv config` ويخبرك بما تغيّر.

يغيّر ملف الأداء عدة إعدادات دفعة واحدة:

| ملف الأداء | الجهد | سقف السياق لكل worker | المراجعة | الفحوص البصرية من الـ workers |
|---|---|---|---|---|
| `max` | الخاص بك | لا يوجد (افتراضي بيئة التشغيل) | كل تسليم، حتى جولتين | مفعّلة |
| `balanced` | الخاص بك | 400k رمز | حين تطلبها قاعدة | معطّلة |
| `economy` | medium | 200k رمز | عند الطلب فقط | معطّلة |

لا يختار ملف الأداء النموذج أبداً؛ فالنموذج تحدده إعدادات بيئة التشغيل لديك. ولا يختار `max` ولا `balanced` الجهد: **الخاص بك** هو جهد الجلسة التي بدأت العمل، حين يعمل على بيئة التشغيل نفسها (Claude Code، Codex)، وإلا فما تقوله إعدادات بيئة التشغيل لديك. الإعداد الذي تغيّره صراحةً يتقدّم على ملف الأداء. يعرض `nrv config list` كل إعداد وقيمته ومصدره. المرجع الكامل في [docs/configuration.md](./docs/configuration.md). ملفات الأداء موجودة بدءاً من 0.15 فقط.

**لكل مشروع.** يكتب المنسّق كل موجز (brief) وفق قالب موجز. يأتي المحرّك بأربعة قوالب: `slim` (الافتراضي: أسطر قصيرة بعناوين، وكلمات المستخدم محفوظة في ملف)، و`standard` (الأقسام الستة)، و`detailed` (الأقسام الستة مع بنية مقترحة والطريقة ومعيار لكل بند)، و`karpathy` المستوحى من [منشور Andrej Karpathy على X](https://x.com/karpathy/status/2105819303471976479) ومن [2025 Year in Review](https://karpathy.bearblog.dev/year-in-review-2025/): قالب slim مع ملخص بلغة بسيطة ومخطط، وصفحة HTML شارحة حين تفيد، بتكلفة tokens أعلى لكل تسليم. يختار `nrv config set briefing.template detailed --project` قالبًا للمشروع، ويعرضها `nrv brief templates` كلها. لتعديل قالب أو إنشاء قالبك، مثل `juridico`، شغّل `nrv brief init juridico --from standard --project`: النسخة في `.nirvana/brief-templates/` تتقدّم على `~/.nirvana/brief-templates/` وعلى قالب المحرّك. ما زال `briefing.altitude` يعمل كاسم بديل مهجور. القواعد المكتوبة بنص حر توضع في `CLAUDE.md` أو `AGENTS.md` أو `GEMINI.md` الخاص بالمشروع، فوق كتلة Nirvana التي يعيد `nrv init` كتابتها؛ يقرؤها وكيلك وينقلها إلى الموجزات التي يكتبها. يكفي أن تطلب: *"في هذا المشروع، استخدم موجزات detailed"*، *"أضف إلى CLAUDE.md في هذا المشروع: كل مُخرَج بالبرتغالية البرازيلية"*.

## لماذا لعبارة "العمل منجز" معنى هنا

يمكن للمنسّق أن يعلن أي شيء في رسالته الأخيرة. يسند Nirvana-OS كل تسليم بأشياء يمكنك فتحها على القرص.

- **مسار التدقيق.** كل توزيع وحكم بوابة وتسليم هو حدث بالإلحاق فقط في `~/.harness-logs/<date>/audit.jsonl`. كل تشغيل بـ `--exec` يترك أيضاً سجلاً في `.nirvana/run-kernel.sqlite` الخاص بالمشروع. يعرض `nrv audit-view <project>` السلسلة كاملة.
- **متحقَّق منه على القرص.** يقارن `verify-deliverable` ما وعد به الموجز بالملفات الموجودة فعلاً، وتشغّل بوابة الجودة معايير تقييم لكل نوع ملف، مع جولات تصحيح عند الإخفاق. التشغيل الذي تصمد إخفاقاته الجسيمة بعد التصحيحات يُحجب ولا يُسلَّم.
- **موجزات بمعايير.** يحمل كل موجز طلب المستخدم بنصه الحرفي ومعايير "يُعدّ منجزاً حين" قابلة للملاحظة؛ والمعايير الموسومة `(blocking)` هي التي تقرر ما إذا كان التسليم يجتاز.
- **الإنفاق تحت سيطرتك.** لا يُضبط أي سقف للتكلفة ما لم تطلبه (*"حدّد سقف كل تشغيل بـ US$ 5"* يضبط `budget.default_max_cost_usd`).

## مرجع الأوامر

للوكلاء والمستخدمين المتقدمين. يسرد `nrv help` كل شيء؛ ويعطي `nrv <command> --help` خيارات كل أمر. المرجع الكامل: [docs/CLI.md](./docs/CLI.md).

| الأمر | ما يفعله |
|---|---|
| `nrv doctor` | فحص السلامة: بيئات التشغيل، والخطافات، وروابط skills، والتبعيات، والسجلات، والتراخيص |
| `nrv init <dir>` | يجعل مجلداً مشروع Nirvana (`--orchestrators=always`، `--scope=project\|merge\|global`) |
| `nrv list-businesses` / `list-squads` / `list-clones` | تصفّح السجلات الثلاثة |
| `nrv find "<need>"` / `nrv search "<topic>"` | مرشحون مرتّبون لطلب ما / بحث بالكلمات المفتاحية عبر المكتبات |
| `nrv brief template\|templates\|check\|decide\|init` | الموجز الذي يكتبه المنسّق لشركة واحدة وفق قالب موجز |
| `nrv dispatch <business> --brief-file <file> --exec` | تشغيل شركة على موجز؛ `--squad <slug>[:<capability>]` أو `--agent-x` أو `--auto` تسمّي أهدافاً أخرى. يرفض العمل دون `--exec` |
| `nrv run-track status\|stop <run>` | قراءة حالة تشغيل، أو إيقافه بشكل نظيف |
| `nrv revise <project> "<change>"` | تغيير تسليم في جلسة بيئة التشغيل نفسها |
| `nrv audit-view <project>` | سلسلة التدقيق لتشغيل ما |
| `nrv activate <squad>\|--all` | تجهيز بيئة squad مسبقاً في `~/.nirvana/envs/<squad>` |
| `nrv config list\|get\|set\|unset\|explain` | الإعدادات، مع `--global` أو `--project` |
| `nrv skill list\|show\|add\|release\|remove\|search` | كتالوج Agent Skills الذي يجلب منه التشغيل المهارات |
| `nrv update [--check]` / `nrv update <pack>` | تحديث المحرك / حزمة |
| `nrv validate <squad\|business\|clone> <slug> [--fix]` | بوابة قبول لكيان واحد |
| `nrv team candidates\|init\|sync\|status\|remove\|flow` | فريق وكلاء مبني من مكتبتك، على OpenBot أو Bot Mode في Hermes أو Claude Code |
| `nrv bot list\|ask\|status` | تسليم جزء من العمل إلى وكيل تحتفظ به في OpenBot أو إلى Bot في Hermes |
| `nrv browser` / `nrv computer` / `nrv tools status` | متصفح الويب وتطبيقات سطح المكتب الخاصة بـ Nirvana للعمّال (Playwright CLI وOpen Computer Use)، معطّلة حتى يفعّلها `tools.browser` أو `tools.computer`، وتُثبَّت عند أول استخدام؛ لا يسأل أبداً أي متصفح يستخدم. يمنح `nrv computer setup` أذونات macOS مرة واحدة |
| `nrv glance` | قمرة قيادة على الويب (`--read-only` للتصفح فقط) |
| `nrv uninstall --engine` | إزالة المحرك مع الإبقاء على محتواك |

## الأسئلة الشائعة

**هل أحتاج إلى معرفة البرمجة؟** لا. تصف النتائج بلغة بسيطة؛ ووكيلك يشغّل Nirvana، والشركات وsquads تكتب وتتحقق وتسلّم.

**هل يحل محل وكيلي؟** لا. يعمل فوقه. العمل الموزَّع يجري على بيئة تشغيل جلستك ما لم تسمِّ غيرها: Claude Code أو Codex أو Antigravity أو Pi أو Kimi أو Grok أو Qwen Code أو OpenCode أو Muse Code.

**أين يعيش عملي؟** على جهازك: المحتوى في `~/businesses` و`~/squads` و`~/businesses/_library/dna`، والمخرجات في `outputs/` الخاص بكل مشروع. لا توجد سحابة Nirvana في الحلقة.

**ماذا لو لم يناسب أي شيء في مكتبتي؟** يعمل الطلب رغم ذلك، على `agent-x`، الوكيل العام. ويمكنك أيضاً أن تطلب من وكيلك إنشاء الشركة أو الـ squad الناقصة.

**Windows؟** أصلي، عبر Bun، دون حاجة إلى WSL. إذا كنت تفضّل WSL، فثبّت كل شيء داخل Ubuntu، بما في ذلك وكيلك.

## حل المشكلات

- **يُظهر PowerShell العلامة `>>` وينتظر.** بقيت علامة اقتباس مفتوحة أثناء اللصق. اضغط Ctrl+C أو افتح نافذة جديدة، ثم الصق السطر الواحد مجدداً.
- **يُظهر macOS العبارة "Saving session… [Processo concluído]" بعد إغلاق Terminal.** هذا Terminal يغلق الصدفة، وليس خطأ.
- **يعيد التثبيت 404.** ينقص الوسمَ الحرفُ `v` في أوله، أو أن ذلك الإصدار غير موجود.
- **يفشل تحديث حزمة بخطأ في الترخيص.** نزّل الحزمة مجدداً من squads.sh وشغّل إعدادها.
- **أي شيء آخر.** يفحص `nrv doctor` التثبيت كله ويفحص `nrv install --check` الخطافات وPATH. المزيد في [INSTALL.md](./INSTALL.md#troubleshooting).

## الترخيص والتأليف والحالة

المؤلف: **Luiz Gustavo Vieira Rodrigues (gutomec / Prospecteezy)**. لا مؤلفين مشاركين.

الترخيص: MIT. المحرك مفتوح المصدر: يمكنك استخدامه وتعديله وتوزيعه وبيعه مع الإبقاء على إشعار حقوق النشر. نُشرت الإصدارات حتى 0.19.18 بموجب Nirvana-OS Sustainable Use License (SUL) v1.0. للحزم المباعة على squads.sh ترخيصها الخاص، واسم Nirvana-OS مشمول بـ [TRADEMARK.md](./TRADEMARK.md). اقرأ [LICENSE](./LICENSE) للنص الكامل.

الحالة: بيتا (0.x، حالياً 0.19.79). المحرك يعمل اليوم ويُثبَّت في دقائق. توقّع أن تستمر الواجهة في التغيّر حتى الإصدار 1.0.
