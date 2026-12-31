<div align="center">

<img src="./docs/assets/banner-week1.png" alt="Nirvana-OS: एक वाक्य अंदर, तैयार काम बाहर। समानांतर एजेंट workflows क्वालिटी गेट से होकर एक जगह मिलते हैं।" width="100%">

# Nirvana-OS

**चलाने के लिए तैयार एजेंटिक ऑपरेशंस।** एक वाक्य अंदर। तैयार काम बाहर।

[![GitHub stars](https://img.shields.io/github/stars/gutomec/nirvana-os-engine)](https://github.com/gutomec/nirvana-os-engine/stargazers)
[![version](https://img.shields.io/github/v/release/gutomec/nirvana-os-engine?label=version)](./CHANGELOG.md)
[![CI](https://github.com/gutomec/nirvana-os-engine/actions/workflows/smoke.yml/badge.svg)](https://github.com/gutomec/nirvana-os-engine/actions/workflows/smoke.yml)
[![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)
[![skills.sh](https://skills.sh/b/gutomec/nirvana-os-engine)](https://skills.sh/gutomec/nirvana-os-engine)

**macOS, Linux और WSL**

```bash
curl -fsSL https://gutomec.github.io/nirvana-os-engine/install.sh | bash
```

**Windows (PowerShell)**

```powershell
irm https://gutomec.github.io/nirvana-os-engine/install.ps1 | iex
```

[दस्तावेज़ीकरण](https://gutomec.github.io/nirvana-os-engine/) · [Packs](https://squads.sh/en/packs) · [सचित्र इंस्टॉल](https://gutomec.github.io/nirvana-os-engine/install.html) · [Beta](https://gutomec.github.io/nirvana-os-engine/beta.html) · [Changelog](./CHANGELOG.md)

**इसे अपनी भाषा में पढ़ें:** [English](./README.md) · [Português](./README.pt-BR.md) · [Español](./README.es.md) · [中文](./README.zh.md) · [हिन्दी](./README.hi.md) · [العربية](./README.ar.md)

</div>

---

## आप अपने एजेंट से बात करते हैं। आपका एजेंट Nirvana चलाता है।

आप पहले से एक टर्मिनल एजेंट के साथ काम करते हैं: Claude Code, Codex, Antigravity, Pi, Grok या कोई और। एक प्रॉम्प्ट से एक अच्छा जवाब मिलता है। असली काम के लिए एक शोधकर्ता, एक लेखक, एक समीक्षक और एक ऑपरेटर चाहिए, साथ में इसका रिकॉर्ड कि किसने क्या किया।

Nirvana-OS आपके एजेंट को वह संगठन देता है। आप सादी भाषा में माँगते हैं, और एजेंट Nirvana का उपयोग करके सही कंपनियाँ, squads और mind-clones चुनता है, उन्हें डिस्पैच करता है, जो लौटकर आता है उसे जाँचता है और आपको रसीद दिखाता है। आपको कोई नया इंटरफ़ेस नहीं सीखना पड़ता और रोज़मर्रा में कमांड टाइप नहीं करनी पड़तीं। नीचे दी गई कमांड वह संदर्भ हैं जिसका आपका एजेंट उपयोग करता है, और जब आप चाहें तब वे आपके लिए भी मौजूद हैं।

## यह क्या है

Nirvana-OS एक Bun-नेटिव, रनटाइम-अज्ञेय मल्टी-एजेंट सिस्टम है। यह उस एजेंट के ऊपर चलता है जिसे आप पहले से इस्तेमाल करते हैं और कभी उसकी जगह नहीं लेता। यह तीन तरह के कंटेंट के साथ काम करता है, और तीनों आपकी मशीन पर फ़ोल्डर हैं:

| स्तंभ | यह क्या है | यह कहाँ रहता है |
|---|---|---|
| **कंपनियाँ (businesses)** | संगठन चार्ट वाले संगठन। डिस्पैच की गई कंपनी एक अकेले एजेंट के रूप में चलती है जो उसकी सीटों की भूमिका निभाता है, squads को उनके कार्ड के ज़रिए इस्तेमाल करता है और mind-clones को चैनल करता है | `~/businesses/` |
| **Squads** | पोर्टेबल एजेंट टीमें, जिनमें एजेंट, tasks और workflows हैं जिन्हें डिस्पैच किया गया एजेंट अपनी पद्धति के रूप में अपनाता है | `~/squads/` |
| **Mind-clones** | पाँच परतों में पर्सोना DNA, ताकि एक एजेंट किसी ख़ास विशेषज्ञ की पद्धति से सोचे और लिखे | `~/businesses/_library/dna/` |

इंजन बिना कंटेंट के आता है। आप अपने एजेंट से कहकर कंपनियाँ, squads और clones बनाते हैं, या [squads.sh](https://squads.sh/en/packs) से एक pack इंस्टॉल करते हैं।

## इंस्टॉल

यह README 0.19.77 के बारे में है, जो मौजूदा **स्टेबल** release है और जिसे इस पेज के ऊपर दी गई एक-लाइन कमांड इंस्टॉल करती है। Node की ज़रूरत नहीं है। अगर [Bun](https://bun.sh) नहीं है, तो दोनों में से कोई भी इंस्टॉलर उसे बिना sudo और बिना एडमिन अधिकारों के आपके यूज़र फ़ोल्डर (`~/.bun`) में रख देता है और आगे बढ़ता है।

चलाने से पहले:

- **macOS:** कुछ तैयार नहीं करना है।
- **Windows (PowerShell):** कुछ तैयार नहीं करना है, और एडमिन अधिकारों की ज़रूरत नहीं।
- **Linux (Ubuntu):** `sudo apt update && sudo apt install -y curl unzip`।
- **Windows के साथ WSL (Ubuntu):** एडमिन के रूप में खोले गए PowerShell में `wsl --install` चलाएँ, रीबूट करें, Ubuntu ऐप खोलें और अपना Linux यूज़र बनाएँ। फिर Linux की तरह `curl` और `unzip` इंस्टॉल करें और Ubuntu के अंदर `bash` वाली कमांड चलाएँ। आपका AI एजेंट (Claude Code, Codex, Antigravity) भी Ubuntu के अंदर ही इंस्टॉल होना चाहिए, और आपके प्रोजेक्ट `~` में रहें, `/mnt/c` में नहीं, जो धीमा है।

यह आपकी मशीन पर क्या बदलता है:

- इंजन, `~/.nirvana/skills` में;
- `nirvana` skill, उसे मिलने वाले हर एजेंट रनटाइम से जोड़ी गई: `~/.claude/skills`, `~/.codex/skills`, `~/.gemini/config/skills` (Antigravity), `~/.pi/agent/skills` और `~/.agents/skills` (OpenClaw);
- `nrv` और `nrv-hermes`, `~/.local/bin` में, साथ में आपकी shell प्रोफ़ाइल में PATH की एक लाइन (Windows पर यूज़र PATH);
- Claude Code, Antigravity और Codex में ऑडिट hooks;
- खाली कंटेंट फ़ोल्डर `~/squads`, `~/businesses` और `~/businesses/_library/dna`।

इसे दोबारा चलाना सुरक्षित है। **टर्मिनल बंद करें और नया खोलें** ताकि `nrv` आपके PATH पर हो, और `nrv --version` से जाँचें; यह `0.19.77` दिखाता है। फिर अपने एजेंट से कहें: *"जाँचो कि Nirvana-OS सही तरह से इंस्टॉल हुआ है।"* वह `nrv doctor` चलाता है। Exit 1 का मतलब सिर्फ़ चेतावनियाँ है; exit 2 बताता है कि क्या फ़ेल हुआ।

`curl | bash` के ज़रिए इंस्टॉलर कोई सवाल नहीं पूछता। इंस्टॉल के समय परफ़ॉर्मेंस प्रोफ़ाइल चुनने के लिए उसे आगे पास करें: आख़िरी `bash` की जगह `bash -s -- --profile=balanced` लिखें। आप इसे बाद में अपने एजेंट से कहकर भी सेट कर सकते हैं ([सेटिंग्स](#सेटिंग्स) देखें)।

हर सिस्टम के लिए चरण-दर-चरण गाइड [डॉक्यूमेंटेशन साइट](https://gutomec.github.io/nirvana-os-engine/install.html) पर है, साथ में [beta के लिए एक पेज](https://gutomec.github.io/nirvana-os-engine/beta.html), और [INSTALL.md](./INSTALL.md) में भी, दूसरे रास्तों के साथ (skills.sh के ज़रिए `nirvana` skill, क्लोन से इंस्टॉल)।

## प्रोजेक्ट शुरू करें

वह फ़ोल्डर खोलें जिसमें आप काम करना चाहते हैं, वहाँ अपना एजेंट शुरू करें और कहें: *"इस फ़ोल्डर को Nirvana-OS प्रोजेक्ट के रूप में सेट करो।"* एजेंट `nrv init .` चलाता है, जो `.nirvana/project.yaml` लिखता है और `AGENTS.md` में एक छोटा नोट, जिसे हर समर्थित एजेंट पढ़ता है। डिलिवरेबल प्रोजेक्ट के अंदर `outputs/` में आते हैं।

वह नोट आपके एजेंट को हमेशा की तरह काम करते रहने देता है। वह Nirvana का उपयोग सिर्फ़ तब करता है जब आपका अनुरोध उसकी माँग करे:

- आप उसका नाम लें ("Nirvana का उपयोग करके…", "nirvana के ज़रिए");
- आप अपनी किसी कंपनी, squad या mind-clone का नाम लें या उसकी ओर इशारा करें ("मेरी लॉन्च कंपनी", "copy squad", "Hormozi की आवाज़ में"), किसी pack का नाम भी;
- आप कहें कि काम, या उसका कोई हिस्सा, किसी दूसरे रनटाइम पर चले ("इसकी समीक्षा के लिए Codex का उपयोग करो")।

अगर आप चाहते हैं कि Nirvana किसी प्रोजेक्ट के हर डिलिवरेबल को ऑर्केस्ट्रेट करे, तो कहें *"इस प्रोजेक्ट में सब कुछ Nirvana से ऑर्केस्ट्रेट करो"*। एजेंट `nrv init . --orchestrators=always` चलाता है। बदलाव लागू होने के लिए एक नया सत्र खोलें। 0.14 पर सेट किया गया प्रोजेक्ट अपना पूरा कॉन्ट्रैक्ट तब तक रखता है जब तक आप `nrv init .` दोबारा नहीं चलाते, जो उसे उसी जगह on-demand नोट से बदल देता है (`--orchestrators=always` पूरा कॉन्ट्रैक्ट रखता है) और आपकी अपनी लाइनें बनाए रखता है।

इसके बाद आप सादी भाषा में अपने एजेंट से बात करते हैं और वह Nirvana-OS इस्तेमाल करता है। रोज़मर्रा में आप कमांड टाइप नहीं करते।

## अपने एजेंट से क्या कहें

| आप कहते हैं | आपका एजेंट चलाता है |
|---|---|
| "मेरे पास कौन-सी कंपनियाँ / squads / mind-clones हैं?" | `nrv list-businesses`, `nrv list-squads`, `nrv list-clones` |
| "Nirvana का उपयोग करके X के लिए लॉन्च copy लिखो।" | harness: कंपनी चुनता है, एक ब्रीफ़ लिखता है, `nrv dispatch … --exec` |
| "इसे copy squad से चलाओ, Codex पर।" | `nrv dispatch --squad <slug> … --exec --runtime codex` |
| "वह रन रोको।" | `nrv run-track stop <run>` |
| "जो तुमने डिलिवर किया उसमें हेडलाइन बदलो।" | `nrv revise <project> "<change>"` |
| "मुझे दिखाओ कि उस रन ने क्या किया।" | `nrv audit-view <project>` |
| "मेरे सभी squads की dependencies इंस्टॉल करो।" | `nrv activate --all` |
| "Nirvana-OS अपडेट करो।" | `nrv update` |
| "मेरा Genesis Circle pack अपडेट करो।" | `nrv update genesis-circle` |
| "Nirvana को economy मोड में डालो।" | `nrv config set execution.profile economy --global` |
| "इस रन में pdf स्किल इस्तेमाल करो।" | `nrv dispatch … --exec --skill pdf` |

बड़े अनुरोध भी इसी तरह काम करते हैं:

```text
Nirvana-OS का उपयोग करके podcast-empire नाम की एक कंपनी बनाओ जो एक साथ 3 पॉडकास्ट
बनाए, प्रकाशित करे और उनसे कमाई करे। हर शो का अपना niche, एक AI होस्ट, एक
संपादकीय कैलेंडर और एक स्वतंत्र मुद्रीकरण फ़नल हो। लगभग 7 कर्मचारी।
```

```text
Nirvana-OS का उपयोग करके <author> के सार्वजनिक काम को एक पूरे AI mind-clone में बदलो।
```

```text
Nirvana-OS का उपयोग करके एक लॉन्च पैकेज तैयार करो: मार्केट रिसर्च, लैंडिंग पेज की copy
और एक विस्तृत प्रतिस्पर्धी विश्लेषण।
```

एजेंट ऑर्केस्ट्रेट करता है और डिलिवरेबल ख़ुद कभी नहीं लिखता। वह जो भी कंपनी चुनता है उसे अपना ब्रीफ़ और अपना रन मिलता है, और जब हिस्से एक-दूसरे से स्वतंत्र हों तो ये समानांतर में चलते हैं।

<div align="center">
  <img src="./docs/assets/nirvana-promo-en-readme.gif" alt="एक गद्य आदेश अंदर, एक पूरा AI समूह जुड़ता है और डिलिवर करता है" width="100%">
</div>

## आपके बॉट और टीमें

अगर आप अपने एजेंट किसी बॉट होस्ट में रखते हैं, तो Nirvana-OS वहाँ भी काम करता है: Nightly Labs का [OpenBot](https://github.com/nightly-labs/openbot), [Hermes Agent](https://github.com/NousResearch/hermes-agent) का Bot Mode, Orca और OpenMausBot। आपको कुछ सेट नहीं करना और कोई कमांड नहीं लिखनी: आप बॉट से अपने शब्दों में कहते हैं। बॉट सबसे पहले आपका है। वह Nirvana-OS का उपयोग तब करता है जब आप Nirvana का नाम लेते हैं, अपने किसी बिज़नेस, squad या mind-clone का नाम लेते हैं, या टीम माँगते हैं। बाकी हर अनुरोध का जवाब वह पहले की तरह देता है।

| आप कहते हैं | क्या होता है |
|---|---|
| "मेरे बिज़नेस से इस प्रोजेक्ट के लिए टीम बनाओ।" | आपका एजेंट भूमिकाएँ चुनता है और हर भूमिका के लिए एक एजेंट बनाता है, हर एक अपने mind-clone के साथ, फिर बताता है कि टीम में कौन है। OpenBot और Hermes में आप हर एक को काम करते देखते हैं। |
| "इस टीम को मेरे Hermes में बॉट के रूप में बनाओ।" | हर सदस्य के लिए एक Bot, जिसका नाम और भूमिका Hermes की सूची में होती है। आप अनुरोध ऑर्केस्ट्रेटर को भेजते हैं और वह बाकी के साथ प्रोजेक्ट चलाता है। |
| "मैं इस squad को यहाँ वर्कफ़्लो के रूप में चलते देखना चाहता हूँ।" | OpenBot में squad के चरण एक वर्कफ़्लो बन जाते हैं, जो नतीजा देने से पहले आपकी मंज़ूरी का इंतज़ार करता है। आप इसे शेड्यूल कर सकते हैं। |
| "इस पेज की तस्वीरों के लिए मेरा इमेज बॉट इस्तेमाल करो।" | जिस एजेंट से आप बात कर रहे हैं, वह किसी भी runtime पर यह हिस्सा OpenBot या Hermes के आपके बॉट को सौंपता है और फ़ाइलें वापस लाता है। |
| "मैं चाहता हूँ कि मेरे सभी बॉट हमेशा Nirvana का उपयोग करें।" | हर बॉट अपनी हर डिलिवरी Nirvana-OS से होकर भेजता है। "सिर्फ़ जब मैं कहूँ" कहने पर पहले जैसा हो जाता है। |

एक बात आपके हाथ में रहती है। OpenBot का एजेंट दूसरे एजेंटों को तभी जवाब देता है जब आप उसके लिए **Local scripts** चालू करते हैं (Agent settings → Rules → Permissions); कोई एजेंट इसे आपके लिए चालू नहीं कर सकता। टीम तुरंत बन जाती है: तैयार होने पर आप देखते हैं कि उसमें कौन है, और कोई भी बदलाव बाद में माँगते हैं।

## ज़रूरत पर स्किल्स

एक रन Claude Code, Codex या किसी और रनटाइम में कुछ भी इंस्टॉल किए बिना [Agent Skills](https://agentskills.io/specification) ला सकता है। आपके रनटाइम में आपके इंस्टॉल किए सारे टूल, MCP सर्वर और स्किल्स बने रहते हैं, और रन की स्किल्स उनके ऊपर जुड़ती हैं: वे उसी रन के लिए आपके प्रोजेक्ट से बाहर कॉपी होती हैं, और worker उन्हें पाथ से पढ़ता है।

एक रन वे स्किल्स लाता है जिनका आप नाम लेते हैं (*"इस रन में pdf स्किल इस्तेमाल करो"*, `--skill <id या owner/repo#name>`), जो उसका बिज़नेस, उसकी सीटें या उसका squad `skills:` में लिखते हैं, और `balanced` प्रोफ़ाइल में कैटलॉग से अधिकतम दो और, उस हिस्से के लिए जो पहले वाली नहीं संभालतीं। कैटलॉग में न मिलने वाला नाम skills.sh पर खोजा जाता है। `nrv skill list`, `add`, `search` और `remove` कैटलॉग संभालते हैं; सेटिंग्स और होस्ट ऐप क्या पढ़ता है, इसके साथ पूरा संदर्भ [docs/skills.md](./docs/skills.md) में है।

## Packs

Packs क्यूरेट की गई कंपनियाँ, squads और mind-clones हैं, जो [squads.sh](https://squads.sh/en/packs) पर बिकते हैं।

**संस्थापक बंडल [Genesis Circle](https://squads.sh/pt/nirvana-os) बिक चुका है।** जिन्होंने इसे ख़रीदा है, वे इसे डाउनलोड और अपडेट करते रह सकते हैं। बिक्री पर उपलब्ध packs:

[Starter](https://squads.sh/en/packs/starter) · [Marketing & Growth](https://squads.sh/en/packs/marketing-growth) · [Creative Studio](https://squads.sh/en/packs/creative-studio) · [Web Design](https://squads.sh/en/packs/web-design) · [Motion Design Genius](https://squads.sh/en/packs/motion-design-genius) · [Masterpiece](https://squads.sh/en/packs/masterpiece) · [Creators](https://squads.sh/en/packs/creators) · [Publishing & Knowledge](https://squads.sh/en/packs/publishing-knowledge) · [Research & Intelligence](https://squads.sh/en/packs/research-intelligence) · [Engineering & DevOps](https://squads.sh/en/packs/engineering-devops) · [Game Development](https://squads.sh/en/packs/game-development) · [Legal & Compliance](https://squads.sh/en/packs/legal-compliance) · [Accounting & Consulting](https://squads.sh/en/packs/accounting-consulting) · [Commerce & Backoffice](https://squads.sh/en/packs/commerce-backoffice) · [Fintech & Crypto](https://squads.sh/en/packs/fintech-crypto) · [Health Management](https://squads.sh/en/packs/health-management) · [Education](https://squads.sh/en/packs/education) · [Food & Hospitality](https://squads.sh/en/packs/food-hospitality) · [Real Estate & Construction](https://squads.sh/en/packs/realestate-construction)

स्टोर में हमेशा कुछ नया होता है: फ़्लैश सेल अक्सर आती हैं, और विशेष packs सीमित समय के लिए बिकते हैं। [packs पेज](https://squads.sh/en/packs) दिखाता है कि आज क्या खुला है।

1. squads.sh पर pack ख़रीदें और अपने डैशबोर्ड से उसकी zip डाउनलोड करें।
2. पूरा आर्काइव अनज़िप करें और उस फ़ोल्डर में टर्मिनल खोलें जिसमें `setup.sh` है:
   - macOS: zip पर डबल-क्लिक करें, Terminal में `cd ` (स्पेस के साथ) टाइप करें, फ़ोल्डर को विंडो पर खींचें और Enter दबाएँ;
   - Windows: zip पर राइट-क्लिक करें, **Extract All** चुनें, फ़ोल्डर खोलें, किसी खाली जगह पर राइट-क्लिक करें और **Open in Terminal** चुनें;
   - Linux और WSL: `cd ~/Downloads && unzip <फ़ाइल>.zip -d <फ़ोल्डर> && cd <फ़ोल्डर>`। WSL पर पहले zip को `/mnt/c/Users/<यूज़र>/Downloads` से `~/Downloads` में कॉपी करें।
3. setup चलाएँ:
   - macOS, Linux और WSL: `bash setup.sh`
   - Windows: `powershell -ExecutionPolicy Bypass -File setup.ps1`

   setup ज़रूरत हो तो Bun इंस्टॉल करता है, इंजन इंस्टॉल या अपडेट करता है, कंटेंट को `~/squads`, `~/businesses` और `~/businesses/_library/dna` में कॉपी करता है, इंडेक्स दोबारा बनाता है और pack का लाइसेंस `~/.nirvana-license/packs/<pack>/` में रखता है। वह इंजन को कभी पुराने release से नहीं बदलता, इसलिए beta, beta ही रहता है।
4. अपने एजेंट से बात करें: *"Nirvana से बताओ कि Genesis Circle pack ने मुझे क्या दिया"*, फिर किसी कंपनी, squad या pack का नाम लेकर काम माँगें।

**Squads को सक्रिय करना।** किसी squad की dependencies उसके पहली बार चलने पर, ज़रूरत के हिसाब से, उसके अपने environment `~/.nirvana/envs/<squad>` में इंस्टॉल होती हैं। सबको पहले से तैयार करने के लिए अपने एजेंट से कहें: *"मेरे सारे Nirvana squads सक्रिय करो।"* वह `nrv activate --all` चलाता है, जो Node और Python पैकेज, सिस्टम प्रोग्राम, API keys और environment variables, MCP सर्वर और मॉडल कवर करता है। एजेंट को विफलताओं की सूची मिलती है, हर एक के साथ उसे ठीक करने वाली सटीक कमांड; `brew`, `sudo` या `winget` इस्तेमाल करने वाली किसी भी चीज़ से पहले, और किसी भी API key के लिए, वह आपकी अनुमति माँगता है। बड़े pack पर पहली बार चलाने में कई मिनट लगते हैं।

**Pack अपडेट करना।** अपने एजेंट से उसे अपडेट करने को कहें, या `nrv update <pack-slug>` चलाएँ, उदाहरण के लिए `nrv update genesis-circle`। आपने जिन components में बदलाव किए हैं, अपडेट उन्हें बदलने से पहले उनका बैकअप `~/.nirvana/backups/packs/<pack>/` में लेता है। `nrv update <pack> --changes` बताता है कि पिछले अपडेट ने क्या बदला, और `--restore <kind>/<component>` आपका अपना वापस लाता है और अगले अपडेट उसे नहीं बदलते। अगर अपडेट लाइसेंस त्रुटि के साथ फ़ेल हो, तो squads.sh से pack दोबारा डाउनलोड करें और उसका setup एक बार और चलाएँ; इससे लाइसेंस भी रिफ़्रेश हो जाता है।

## इंजन अपडेट करना

अपने एजेंट से Nirvana-OS अपडेट करने को कहें, या `nrv update` चलाएँ। यह पहले `~/.nirvana/skills` का बैकअप लेता है और आपकी सेटिंग्स और कंटेंट रखता है। `nrv update --check` बिना कुछ बदले बताता है कि वह कौन-सा release इंस्टॉल करेगा।

अपडेट इंजन को कभी पुराने release पर नहीं ले जाता। स्टेबल इंजन सिर्फ़ नए स्टेबल पर जाता है, इसलिए 0.14 इंजन 0.19.77 पर जाता है। Beta सबसे नए बड़े release पर जाता है, beta हो या स्टेबल, इसलिए beta उसके बाद आने वाला स्टेबल बन जाता है। इंजन अपडेट के बाद `nrv update` लाइसेंस वाले हर इंस्टॉल किए गए pack की भी जाँच करता है और नया वर्ज़न होने पर बताता है।

## Betas

Betas GitHub पर prereleases हैं, और ऊपर की एक-लाइन कमांड कभी beta इंस्टॉल नहीं करती। Beta उसका tarball पिन करके इंस्टॉल होता है: नीचे `v<version>` को [release सूची](https://github.com/gutomec/nirvana-os-engine/releases) से उसके टैग से बदलें। टैग की शुरुआत `v` से होती है; उसके बिना डाउनलोड 404 देता है।

macOS, Linux और WSL:

```bash
curl -fsSL https://gutomec.github.io/nirvana-os-engine/install.sh | NIRVANA_ENGINE_URL=https://github.com/gutomec/nirvana-os-engine/releases/download/v<version>/nirvana-os-engine.tar.gz bash
```

Windows (PowerShell), एक ही लाइन में:

```powershell
$env:NIRVANA_ENGINE_URL='https://github.com/gutomec/nirvana-os-engine/releases/download/v<version>/nirvana-os-engine.tar.gz'; irm https://gutomec.github.io/nirvana-os-engine/install.ps1 | iex
```

इसके बाद, अगर विंडो अब भी खुली है, तो `Remove-Item Env:NIRVANA_ENGINE_URL` चलाएँ: जब तक यह variable मौजूद है, `nrv update` पिन किया गया tarball दोबारा इंस्टॉल करता है। Windows कमांड single quotes इस्तेमाल करती हैं, क्योंकि पेस्ट में खोया हुआ double quote PowerShell को `>>` पर इंतज़ार करता छोड़ देता है।

Beta पर आने के बाद, `nrv update` और हर pack setup आपको beta चैनल पर रखते हैं: नए betas, फिर उसके बाद आने वाला स्टेबल।

**स्टेबल पर वापस जाना।** Windows पर, पहले एक नया PowerShell खोलें और `Remove-Item Env:NIRVANA_ENGINE_URL` चलाएँ; यह कहने वाली त्रुटि कि यह मौजूद नहीं है, ठीक है। इस पेज के ऊपर दी गई सामान्य एक-लाइन कमांड चलाएँ। यह beta के ऊपर नवीनतम स्टेबल इंस्टॉल करती है और आपका कंटेंट, packs और सेटिंग्स रखती है। जाँचें कि `nrv --version` अब `beta` नहीं दिखाता, फिर beta के साथ इस्तेमाल किए हर प्रोजेक्ट में `nrv init .` दोबारा चलाएँ ([विवरण](./INSTALL.md#back-to-stable-from-a-beta))।

## सेटिंग्स

सेटिंग्स तब बदलती हैं जब आप कहते हैं। *"Nirvana को economy मोड में डालो"*, *"अधिकतम गुणवत्ता"* या *"क्या कॉन्फ़िगर है?"* काफ़ी हैं; आपका एजेंट `nrv config` चलाता है और बताता है कि क्या बदला।

एक प्रोफ़ाइल कई सेटिंग्स एक साथ बदलती है:

| प्रोफ़ाइल | प्रयास | प्रति worker संदर्भ सीमा | समीक्षा | workers द्वारा दृश्य जाँच |
|---|---|---|---|---|
| `max` | आपका | कोई नहीं (रनटाइम डिफ़ॉल्ट) | हर डिलिवरी, अधिकतम दो दौर | चालू |
| `balanced` | आपका | 400k टोकन | जब कोई नियम माँगे | बंद |
| `economy` | medium | 200k टोकन | सिर्फ़ अनुरोध पर | बंद |

प्रोफ़ाइल कभी मॉडल नहीं चुनती; मॉडल आपके रनटाइम की अपनी कॉन्फ़िगरेशन से तय होता है। `max` और `balanced` प्रयास भी नहीं चुनते: **आपका** का अर्थ है उस सत्र का प्रयास जिसने काम शुरू किया, जब काम उसी रनटाइम (Claude Code, Codex) पर चलता है; नहीं तो वह जो आपके रनटाइम की अपनी कॉन्फ़िगरेशन कहती है। जो सेटिंग आप स्पष्ट रूप से बदलते हैं, वह प्रोफ़ाइल से ऊपर रहती है। `nrv config list` हर सेटिंग, उसका मान और वह कहाँ से आई, यह दिखाता है। पूरा संदर्भ [docs/configuration.md](./docs/configuration.md) है। प्रोफ़ाइल सिर्फ़ 0.15 से मौजूद हैं।

**प्रति प्रोजेक्ट।** ऑर्केस्ट्रेटर हर brief एक brief टेम्पलेट से लिखता है। इंजन चार देता है: `slim` (डिफ़ॉल्ट: लेबल वाली छोटी पंक्तियाँ, उपयोगकर्ता के शब्द एक फ़ाइल में), `standard` (छह खंड), `detailed` (छह खंड, साथ में सुझाई संरचना, तरीका और हर आइटम का एक मानदंड) और `karpathy`, जो Andrej Karpathy की [X पोस्ट](https://x.com/karpathy/status/2105819303471976479) और उनके [2025 Year in Review](https://karpathy.bearblog.dev/year-in-review-2025/) से प्रेरित है: slim के साथ सरल भाषा का सारांश, एक डायग्राम और, जब मदद करे, एक HTML व्याख्या पेज, हर डिलिवरी पर ज़्यादा tokens के साथ। `nrv config set briefing.template detailed --project` प्रोजेक्ट के लिए एक चुनता है, और `nrv brief templates` सबकी सूची देता है। किसी को बदलने या अपना बनाने के लिए, जैसे `juridico`, `nrv brief init juridico --from standard --project` चलाएँ: `.nirvana/brief-templates/` की कॉपी `~/.nirvana/brief-templates/` और इंजन वाली पर भारी पड़ती है। `briefing.altitude` अब भी पुराने उपनाम के रूप में काम करता है। मुक्त-पाठ वाले नियम प्रोजेक्ट की `CLAUDE.md`, `AGENTS.md` या `GEMINI.md` में जाते हैं, उस Nirvana ब्लॉक के ऊपर जिसे `nrv init` दोबारा लिखता है; आपका एजेंट उन्हें पढ़ता है और अपने लिखे briefs में ले जाता है। कह देना काफ़ी है: *"इस प्रोजेक्ट में detailed briefs इस्तेमाल करो"*, *"इस प्रोजेक्ट की CLAUDE.md में जोड़ो: हर डिलिवरेबल ब्राज़ीलियाई पुर्तगाली में"*।

## यहाँ "काम हो गया" का मतलब कुछ क्यों है

एक ऑर्केस्ट्रेटर अपने अंतिम संदेश में कुछ भी घोषित कर सकता है। Nirvana-OS हर डिलिवरी के पीछे ऐसी चीज़ें रखता है जिन्हें आप डिस्क पर खोल सकते हैं।

- **ऑडिट ट्रेल।** हर डिस्पैच, गेट का फ़ैसला और डिलिवरी `~/.harness-logs/<date>/audit.jsonl` में एक append-only इवेंट है। हर `--exec` रन प्रोजेक्ट के `.nirvana/run-kernel.sqlite` में भी एक रिकॉर्ड छोड़ता है। `nrv audit-view <project>` यह श्रृंखला दिखाता है।
- **डिस्क पर जाँचा हुआ।** `verify-deliverable` ब्रीफ़ के वादे की तुलना मौजूद फ़ाइलों से करता है, और क्वालिटी गेट फ़ाइल प्रकार के अनुसार rubrics चलाता है, फ़ेल होने पर सुधार के दौर के साथ। जिस रन की गंभीर विफलताएँ सुधारों के बाद भी बची रहें, उसे रोक लिया जाता है और डिलिवर नहीं किया जाता।
- **मानदंडों वाले ब्रीफ़।** हर ब्रीफ़ में यूज़र का अनुरोध शब्दशः होता है, साथ में देखे जा सकने वाले "पूरा तब माना जाए जब" मानदंड; `(blocking)` चिह्नित मानदंड तय करते हैं कि डिलिवरी पास होती है या नहीं।
- **ख़र्च आपके नियंत्रण में।** जब तक आप न माँगें, कोई लागत सीमा सेट नहीं होती (*"हर रन को US$ 5 तक सीमित करो"* `budget.default_max_cost_usd` सेट करता है)।

## कमांड संदर्भ

एजेंटों और पावर यूज़र्स के लिए। `nrv help` सब कुछ सूचीबद्ध करता है; `nrv <command> --help` हर कमांड के विकल्प देता है। पूरा संदर्भ: [docs/CLI.md](./docs/CLI.md)।

| कमांड | यह क्या करता है |
|---|---|
| `nrv doctor` | स्वास्थ्य जाँच: रनटाइम, hooks, skills लिंक, dependencies, रजिस्ट्रियाँ, लाइसेंस |
| `nrv init <dir>` | किसी फ़ोल्डर को Nirvana प्रोजेक्ट बनाता है (`--orchestrators=always`, `--scope=project\|merge\|global`) |
| `nrv list-businesses` / `list-squads` / `list-clones` | तीनों रजिस्ट्रियाँ ब्राउज़ करता है |
| `nrv find "<need>"` / `nrv search "<topic>"` | किसी अनुरोध के लिए रैंक किए गए उम्मीदवार / लाइब्रेरियों में कीवर्ड खोज |
| `nrv brief template\|templates\|check\|decide\|init` | वह ब्रीफ़ जो ऑर्केस्ट्रेटर एक brief टेम्पलेट से एक कंपनी के लिए लिखता है |
| `nrv dispatch <business> --brief-file <file> --exec` | एक ब्रीफ़ पर एक कंपनी चलाता है; `--squad <slug>[:<capability>]`, `--agent-x` या `--auto` दूसरे लक्ष्य बताते हैं। `--exec` के बिना इनकार करता है |
| `nrv run-track status\|stop <run>` | किसी रन की स्थिति पढ़ता है, या उसे साफ़ तरीके से रोकता है |
| `nrv revise <project> "<change>"` | उसी रनटाइम सत्र में एक डिलिवरी बदलता है |
| `nrv audit-view <project>` | एक रन की ऑडिट श्रृंखला |
| `nrv activate <squad>\|--all` | किसी squad का environment पहले से `~/.nirvana/envs/<squad>` में तैयार करता है |
| `nrv config list\|get\|set\|unset\|explain` | सेटिंग्स, `--global` या `--project` के साथ |
| `nrv skill list\|show\|add\|release\|remove\|search` | Agent Skills का कैटलॉग जिससे रन स्किल्स लाता है |
| `nrv update [--check]` / `nrv update <pack>` | इंजन / एक pack अपडेट करता है |
| `nrv validate <squad\|business\|clone> <slug> [--fix]` | एक एंटिटी का प्रवेश द्वार |
| `nrv team candidates\|init\|sync\|status\|remove\|flow` | आपकी लाइब्रेरी से बनी एजेंटों की टीम, OpenBot, Hermes के Bot Mode या Claude Code पर |
| `nrv bot list\|ask\|status` | काम का एक हिस्सा OpenBot के आपके एजेंट या Hermes के Bot को सौंपता है |
| `nrv browser` / `nrv computer` / `nrv tools status` | workers के लिए Nirvana का वेब ब्राउज़र और डेस्कटॉप ऐप्स (Playwright CLI, Open Computer Use), जो `tools.browser` या `tools.computer` चालू करने तक बंद रहते हैं और पहले उपयोग पर इंस्टॉल होते हैं; यह कभी नहीं पूछता कि कौन-सा ब्राउज़र। `nrv computer setup` macOS की अनुमतियाँ एक बार देता है |
| `nrv glance` | वेब कॉकपिट (सिर्फ़ ब्राउज़ करने के लिए `--read-only`) |
| `nrv uninstall --engine` | इंजन हटाता है और आपका कंटेंट रखता है |

## FAQ

**क्या मुझे कोड करना आना चाहिए?** नहीं। आप सादी भाषा में परिणाम बताते हैं; आपका एजेंट Nirvana चलाता है, और कंपनियाँ और squads लिखते, जाँचते और डिलिवर करते हैं।

**क्या यह मेरे एजेंट की जगह लेता है?** नहीं। यह उसके ऊपर चलता है। डिस्पैच किया गया काम आपके सत्र के रनटाइम पर चलता है, जब तक आप कोई दूसरा न बताएँ: Claude Code, Codex, Antigravity, Pi, Kimi, Grok, Qwen Code, OpenCode या Muse Code।

**मेरा काम कहाँ रहता है?** आपकी मशीन पर: कंटेंट `~/businesses`, `~/squads` और `~/businesses/_library/dna` में, डिलिवरेबल हर प्रोजेक्ट के `outputs/` में। लूप में कोई Nirvana क्लाउड नहीं है।

**अगर मेरी लाइब्रेरी में कुछ भी फ़िट न हो?** अनुरोध फिर भी चलता है, `agent-x` पर, जो सामान्य-उद्देश्य वाला एजेंट है। आप अपने एजेंट से वह कंपनी या squad बनाने को भी कह सकते हैं जो मौजूद नहीं है।

**Windows?** नेटिव, Bun के ज़रिए, WSL की ज़रूरत नहीं। अगर आप WSL पसंद करते हैं, तो सब कुछ Ubuntu के अंदर इंस्टॉल करें, अपने एजेंट समेत।

## समस्या-निवारण

- **PowerShell `>>` दिखाता है और इंतज़ार करता है।** पेस्ट में कोई quote खुला रह गया। Ctrl+C दबाएँ या नई विंडो खोलें, फिर वही एक लाइन दोबारा पेस्ट करें।
- **Terminal बंद करने के बाद macOS "Saving session… [Processo concluído]" दिखाता है।** यह Terminal का shell बंद करना है, कोई त्रुटि नहीं।
- **इंस्टॉल 404 देता है।** टैग की शुरुआत में `v` नहीं है, या वह release मौजूद नहीं है।
- **Pack अपडेट लाइसेंस त्रुटि के साथ फ़ेल होता है।** squads.sh से pack दोबारा डाउनलोड करें और उसका setup चलाएँ।
- **कुछ और।** `nrv doctor` पूरे इंस्टॉल की जाँच करता है और `nrv install --check` hooks और PATH की। ज़्यादा जानकारी [INSTALL.md](./INSTALL.md#troubleshooting) में।

## लाइसेंस, लेखकत्व और स्थिति

लेखक: **Luiz Gustavo Vieira Rodrigues (gutomec / Prospecteezy)**। कोई सह-लेखक नहीं।

लाइसेंस: MIT। इंजन ओपन-सोर्स है: आप कॉपीराइट सूचना बनाए रखते हुए इसका उपयोग, बदलाव, वितरण और बिक्री कर सकते हैं। 0.19.18 तक की releases Nirvana-OS Sustainable Use License (SUL) v1.0 के तहत प्रकाशित हुई थीं। squads.sh पर बिकने वाले packs का अपना लाइसेंस है, और Nirvana-OS नाम [TRADEMARK.md](./TRADEMARK.md) के अंतर्गत आता है। पूरा पाठ [LICENSE](./LICENSE) में पढ़ें।

स्थिति: beta (0.x, अभी 0.19.77)। इंजन आज काम करता है और मिनटों में इंस्टॉल होता है। 1.0 तक सतह के बदलते रहने की उम्मीद रखें।
