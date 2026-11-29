# <img src="src-tauri/icons/128x128.png" width="40" align="top"> filetree

Total Commander / Double Commander 스타일의 **2패널 파일 탐색기**. Tauri v2 + Rust + TypeScript, Windows·macOS 공용.
Everything 방식 즉시 파일 검색, TreeSize 방식 병렬 용량 분석, 내장 터미널·vi 편집기, Chrome 북마크 런처까지 한 창에서 씁니다.

[![CI](https://github.com/hiwattc/rust_commander_launcher/actions/workflows/ci.yml/badge.svg)](https://github.com/hiwattc/rust_commander_launcher/actions/workflows/ci.yml)
[![Release](https://github.com/hiwattc/rust_commander_launcher/actions/workflows/release.yml/badge.svg)](https://github.com/hiwattc/rust_commander_launcher/releases)

- 폐쇄망 고려: CDN·외부 네트워크 리소스 없음 (글꼴·아이콘·에디터·터미널 모두 번들)
- 외부 통신 없음: 앱에 HTTP 클라이언트가 없고, 화면은 CSP로 외부 요청을 막고 DNS 미리 조회도 끕니다. 북마크 아이콘은 Chrome이 이미 저장해 둔 것만, 마크다운의 외부 이미지는 받지 않고 "차단됨"으로 표시
- 기획·마일스톤: [`docs/PLAN.md`](docs/PLAN.md)

## 실행 화면

> 화면은 데모 데이터로 찍었습니다.

| 2패널 탐색 · 폴더 트리 · 종류별 색 | 빠른 보기 (Ctrl+Q) — 마크다운 렌더링 |
|---|---|
| ![2패널 탐색](docs/screenshots/main.png) | ![빠른 보기](docs/screenshots/quickview.png) |
| **용량 분석 (TreeSize 방식, 병렬)** | **내장 vi 편집기 (F4)** |
| ![용량 분석](docs/screenshots/sizeview.png) | ![vi 편집기](docs/screenshots/editor.png) |
| **파일 찾기 (⌘⇧P / Ctrl+Shift+P, Everything 방식)** | **Chrome 북마크 런처 (⌘⇧O / Ctrl+Shift+O)** |
| ![파일 찾기](docs/screenshots/finder.png) | ![북마크](docs/screenshots/bookmarks.png) |
| **폴더 비교 (WinMerge 방식) — ① ② 칸에 끌어다 놓기** | **파일 내용 비교 — 바뀐 글자 강조 · 차이 지도** |
| ![폴더 비교](docs/screenshots/compare.png) | ![파일 비교](docs/screenshots/compare-file.png) |
| **펼쳐 보기 (Ctrl+B) · 1열 · 라이트 테마** | |
| ![펼쳐 보기](docs/screenshots/light.png) | |

## 기능 목록

### 탐색
| 기능 | 설명 |
|---|---|
| 1열 / 2열 패널 | Ctrl+1 / Ctrl+2, 가운데 경계 드래그로 비율 조절, 패널마다 탭·뒤로/앞으로 기록 |
| 경로 막대 | 조각 클릭 이동, Ctrl+L 직접 입력(`~` 지원, 파일 경로면 그 파일 선택) |
| 목록 | 이름/확장자/크기/수정일 정렬(폴더 우선), 가상 스크롤(수만 개), 파일 종류별 이름 색 |
| 선택 | 클릭·Ctrl/⌘·Shift, Space/Insert 표시, `+`/`-` 패턴 선택·해제, 타이핑으로 이름 점프(한글 포함) |
| 목록 필터 | Ctrl+F, 현재 폴더 목록을 입력 즉시 거르기 |
| 펼쳐 보기 | Ctrl+B, 현재 폴더 아래 모든 파일을 한 목록으로 (Total Commander 방식) |

### 좌측 사이드바
| 기능 | 설명 |
|---|---|
| 트리 필터 | 즐겨찾기·위치·폴더 트리를 입력 즉시 거르기, 여러 단어 AND, 일치 글자 강조 |
| 파일 검색 | 색인 기반 즉시 검색 (아래 "빠른 파일 검색") — 범위: 전체 / 현재 폴더 아래 |
| 즐겨찾기 | Ctrl+D 추가, 드래그로 추가, 이름 변경·순서 이동 |
| 위치·드라이브 | 홈/바탕화면/문서/다운로드…, Windows 드라이브, macOS 볼륨 |
| 폴더 트리 | 지연 로딩, 활성 패널 따라가기, [용량 분석] 버튼 |

### 파일 작업 (모두 Rust에서 처리)
| 작업 | 단축키 | 비고 |
|---|---|---|
| 새 폴더 / 새 파일 | F7 / Shift+F4 | OS 금지 문자 검증 |
| 이름 변경 | F2 | 확장자 앞까지 선택, 대소문자만 바꾸기 허용 |
| 복사 / 이동 | F5 / F6, Ctrl+C·X·V | 진행률·취소, 충돌 시 덮어쓰기/건너뛰기/새 이름, 자기 안으로 복사 방지 |
| 삭제 | Delete·F8 (휴지통), Shift+Delete (영구) | 확인 대화상자 |
| 드래그 앤 드롭 | 기본 복사, Shift 이동 | 패널↔패널, 트리, 즐겨찾기 · 창 밖으로 끌면 다른 앱(Finder·탐색기·에디터)에 실제 파일로 놓기 |
| 열기 | Enter / 더블클릭 | OS 기본 앱, Finder/탐색기에서 보기, 경로 복사 |

### 보기 · 편집
| 기능 | 단축키 | 설명 |
|---|---|---|
| 빠른 보기 | Ctrl+Q | 반대 패널 자리에 미리보기. 텍스트(UTF-8/EUC-KR/UTF-16 자동 판별), 확장자별 구문 색, 마크다운 렌더링 ↔ 소스 보기, 이미지, 16진수. 폴더는 하위 폴더별 용량·비율 막대 |
| vi 편집기 | F4 / 우클릭 › vi로 편집 | CodeMirror 6 + vim 키 바인딩(`:w` `:q` `:wq` `:q!` `:x`, `/` 검색, 비주얼 모드…), `:set nu`/`rnu` 줄 번호·상대 번호, 인코딩·BOM·줄바꿈 유지 저장, 다른 프로그램이 바꾼 파일 덮어쓰기 경고, 원자적 저장 |
| 내장 터미널 | Ctrl+T | 반대 패널 자리에 선택 폴더 기준 셸 (xterm.js + ConPTY/PTY), 넓게 보기, 패널 이동 시 `cd` 따라가기 |
| 외부 터미널 | 우클릭 › 터미널 열기 | macOS Terminal/iTerm, Windows Terminal → cmd |

### 검색 · 분석 · 런처
| 기능 | 단축키 | 설명 |
|---|---|---|
| 빠른 파일 검색 | 사이드바 · ⌘⇧P | 전체 디스크 이름 색인(병렬 생성, 약 250만 개 15초), 검색 수 ms, 실시간 갱신(FSEvents / ReadDirectoryChangesW), 색인 캐시. 문법: `*.pdf` `ext:docx` `file:` `folder:` `!temp` `size:>10mb` `src/main` `"정확한 구"`. 한글 NFC/NFD 정규화 |
| 파일 찾기 런처 | ⌘⇧P / Ctrl+Shift+P | Spotlight 방식 팝업, 최근 연 항목, ⏎ 열기 · ⌘⏎ 패널에서 보기 · ⇧⏎ Finder · ⌥⏎ 경로 복사 |
| 폴더·파일 비교 | 툴바 [비교] · ⌘⇧D / Ctrl+Shift+D | WinMerge 방식. 패널·사이드바에서 폴더나 파일을 ① ② 칸에 **끌어다 놓아** 지정(두 개를 한 번에 놓거나, 두 항목 선택 후 오른쪽 클릭 → '선택한 두 항목 비교'). 하위 폴더까지 병렬 비교해 **트리 한 장**에 같음·다름·왼쪽만·오른쪽만을 색과 점으로 표시하고, 폴더마다 안쪽 차이 개수(≠3 ①2 ②1)를 보여 줌. 필터(변경·다름·왼쪽만·오른쪽만·같음), 내용/크기·날짜 비교, 제외 목록(`.git, *.tmp`), ①→② / ②→① 복사 후 자동 재비교. 파일을 더블클릭하면 줄 단위 나란히 비교 + 바뀐 글자 강조 + 차이 지도, Alt+↓/↑ 다음/이전 차이, 공백·대소문자 무시, 인코딩·줄바꿈 표시, 바이너리는 처음 다른 위치. **jar 두 개(또는 폴더 비교 안의 jar·class 짝)는 자동으로 디컴파일해 소스끼리 비교** — 비교용 설정(주석 없음, MANIFEST·pom.properties·서명 등 빌드 정보 파일 제외)이라 실제 코드 차이만 보임 |
| Java 디컴파일 | 툴바 [디컴파일] · jar 오른쪽 클릭 | jd-gui 방식. jar · war · ear · class를 끌어다 놓으면 안의 클래스를 **한 번에 모두** 디컴파일(내장 Vineflower, 대형 Spring Boot jar 수 초). 패키지 트리(`com.acme.shop`) + 구문 색 소스, 클래스 찾기, 안에 든 라이브러리 jar도 이어서 디컴파일. 기본값은 깔끔하게: 디컴파일러 주석·오류 덤프·줄 번호 없음(토글로 켬). 결과는 캐시에 남아 다음엔 즉시. **Java 17 이상 필요**(자동 검색, 설정 › Java 경로) |
| 용량 분석 | 트리 [용량 분석] | TreeSize 방식 rayon 병렬 스캔, 크기순 트리·비율 막대·큰 파일 100. 실제 디스크 사용량 기준(스파스 파일 보정), 하드 링크 중복 제거, macOS firmlink 중복 제외 |
| Chrome 북마크 | ⌘⇧O / Ctrl+Shift+O | Chrome·Edge·Whale·Brave 프로필 북마크 + 파비콘, 초성 검색(`ㄴㅇㅈㄷ` → 네이버 지도), 자주 쓰는 순 |
| 시스템 도구 | F9 | 제어판·네트워크·디스크 관리·작업 관리자 등 OS 관리 도구 실행 + OS 단축키 목록 |

### 화면 · 설정
- 테마 13종 (기본 다크/라이트, Nord, Dracula, Solarized, Gruvbox, One Dark, Tokyo Night, Catppuccin, 고대비, 클래식 블루) — 시드 색에서 모든 토큰 파생, 대비 4.5:1 자동 보정
- 글꼴: 내장(Noto Sans KR, JetBrains Mono, D2Coding) + 시스템 글꼴, 크기 9~28px (**Ctrl/⌘ + 마우스 휠**, 상태바 휠, Ctrl +/-/0), 행 간격 3단계
- 설정·탭·즐겨찾기 자동 저장 (원자적 쓰기), 한글 IME 상태에서도 단축키 동작(물리 키 기준)

## 어플리케이션 구성도

```mermaid
flowchart LR
  subgraph UI["프론트엔드 — WebView (Vite + TypeScript, 프레임워크 없음)"]
    direction TB
    main["main.ts<br/>조립 · 툴바 · 단축키 · 레이아웃"]
    pane["pane.ts<br/>패널 · 탭 · 가상 목록 · 선택"]
    side["sidebar.ts<br/>필터 · 즐겨찾기 · 트리 · 즉시 검색"]
    ops["ops.ts · dialogs.ts<br/>파일 작업 흐름 · 모달"]
    over["오버레이 (반대 패널 자리)<br/>quickview · termpanel · sizeview · compare · editor"]
    launch["런처<br/>finder (⌘⇧P) · bookmarks (⌘⇧O) · systools (F9)"]
    look["themes · fonts · icons · settings"]
    api["api.ts — invoke / listen / Channel"]
    main --> pane & side & ops & over & launch & look
    pane & side & ops & over & launch --> api
  end

  subgraph CORE["백엔드 — Rust (Tauri v2, 명령 52개)"]
    direction TB
    lib["lib.rs<br/>명령 등록 · 작업 관리(Jobs) · 상태"]
    fs["fsops · transfer<br/>목록 · 생성 · 이름변경 · 휴지통 · 복사/이동"]
    idx["index · search<br/>이름 색인(arena) · notify 감시 · 캐시"]
    size["sizescan<br/>rayon 병렬 용량 · 하드링크/스파스 보정"]
    view["preview · textfile<br/>인코딩 판별 · 안전 저장"]
    pty["pty · terminal<br/>portable-pty · 외부 터미널"]
    cmp["compare<br/>폴더 트리 병렬 비교 · 줄/글자 diff(similar)"]
    dec["decompile<br/>Java 찾기 · Vineflower 실행 · 캐시"]
    misc["bookmarks · systools · places · settings"]
    lib --> fs & idx & size & cmp & dec & view & pty & misc
  end

  api <-- "invoke (JSON) / 이벤트 / Channel(바이트)" --> lib
  fs & idx & size & cmp & view --> disk[("파일 시스템")]
  pty --> shell[("셸<br/>zsh · bash · pwsh · cmd")]
  misc --> chrome[("Chrome 프로필<br/>Bookmarks · Favicons(SQLite)")]
```

### 계층과 원칙
- **파일 시스템 작업은 전부 Rust**에서 합니다. 프론트는 표시와 흐름만 담당합니다.
- 오래 걸리는 작업(복사, 검색, 용량 분석, 색인)은 **백그라운드 스레드 + 진행 이벤트 + 취소 토큰**으로 돌고 UI는 멈추지 않습니다.
- 에러는 `AppError { userMessage(한국어), detail }` 하나로 통일해 그대로 토스트에 표시합니다.
- OS별 코드는 `cfg(windows)` / `cfg(unix)`로만 갈라 기능은 양쪽에 똑같이 있습니다.

### 주요 데이터 흐름
| 흐름 | 경로 |
|---|---|
| 폴더 열기 | `pane` → `list_dir` → `fsops::list_dir` → `Entry[]` → 가상 목록 렌더 |
| 복사 / 이동 | `ops` → `check_conflicts` → `start_transfer` (스레드) → `transfer-progress` 이벤트 → `transfer-done` |
| 즉시 검색 | 시작 시 `index_start`: 캐시 로드(약 0.1초) → 감시 시작 → 필요 시 재색인 → `index-status` 이벤트. 입력마다 `index_search` (수 ms) |
| 용량 분석 | `size_scan_start` → rayon 병렬 스캔(arena 트리) → `sizescan-done` → 펼칠 때 `size_scan_children` |
| 폴더 비교 | 드롭 → `path_kind` → `dir_compare_start` → 양쪽 트리 rayon 병렬 비교(이름 짝짓기: 정확히 → 대소문자·NFC/NFD 무시) → `compare-done` → 펼칠 때 `dir_compare_children` |
| 파일 비교 | `file_diff` → 인코딩 판별 → Myers 줄 diff + 바뀐 줄 안 글자 diff(UTF-16 위치) → 화면에 보이는 줄만 그림 |
| Java 디컴파일 | `decompile_start` → Java 17+ 찾기 → `java -jar vineflower.jar --folder …` (진행: 출력 줄 수) → 앱 캐시(파일 경로·크기·수정 시각·옵션 해시) → `decompile-done` → `decompile_files`로 트리 |
| 내장 터미널 | `pty_open` (출력은 `Channel<bytes>` 스트림) ↔ `pty_write` / `pty_resize` |
| vi 저장 | `text_write`: 수정 시각 비교(충돌 감지) → 원래 인코딩·BOM·줄바꿈으로 인코딩 → 임시 파일 → rename |

### 소스 구성
```
src-tauri/src/                     Rust 백엔드
  lib.rs        명령 52개 등록, Jobs/Scans/Index/Pty 상태, 앱 수명주기
  error.rs      AppError (한국어 메시지)
  fsops.rs      목록 · 생성 · 이름변경 · 삭제(휴지통) · 경로 해석 · 디스크 사용량
  transfer.rs   복사/이동 (진행·취소·충돌 정책)
  search.rs     재귀 검색 · 매처(NFC 정규화)
  index.rs      Everything 방식 이름 색인 (병렬 생성, notify 감시, 캐시, 검색 문법)
  sizescan.rs   TreeSize 방식 병렬 용량 분석
  decompile.rs  Java 디컴파일 (Java 17+ 찾기, 내장 Vineflower 실행, 캐시, 비교용 빌드 정보 제거)
  compare.rs    WinMerge 방식 폴더 비교(하위 포함, 병렬) · 텍스트 줄/글자 diff · 바이너리 비교
  preview.rs    빠른 보기 (텍스트 인코딩 판별 · 이미지 · 16진수)
  textfile.rs   vi 편집기 읽기/저장 (인코딩·BOM·줄바꿈 유지, 충돌 감지, 원자적 저장)
  pty.rs        내장 터미널 (portable-pty, ConPTY)
  terminal.rs   외부 터미널 열기
  bookmarks.rs  Chromium 계열 북마크 + 파비콘(SQLite)
  systools.rs   OS 관리 도구 목록 · 실행 (화이트리스트)
  places.rs     위치 · 드라이브 · 볼륨
  settings.rs   설정 JSON (원자적 저장)
src/                               TypeScript 프론트엔드
  main.ts       조립 · 툴바 · 단축키 · 오버레이 배치
  pane.ts       패널 (탭, 기록, 정렬, 가상 목록, 선택, 검색 결과 탭)
  sidebar.ts    필터/검색 · 즐겨찾기 · 위치 · 폴더 트리
  ops.ts        파일 작업 대화상자와 흐름
  quickview.ts  빠른 보기          viewer.ts   구문 색 · 마크다운(DOMPurify)
  editor.ts     vi 편집기          termpanel.ts 내장 터미널(xterm.js)
  sizeview.ts   용량 분석 화면     finder.ts   파일 찾기 런처
  bookmarks.ts  북마크 런처        systools.ts 시스템 도구
  decompile.ts  Java 디컴파일 화면 (패키지 트리 · 소스) + 디컴파일 작업 API
  compare.ts    폴더·파일 비교 화면 (드롭 칸, 상태 트리, 나란히 diff)
  themes.ts · fonts.ts · icons.ts · settings.ts · format.ts · paths.ts · dialogs.ts · dnd.ts · api.ts
```

### 사용 기술
| 영역 | 사용 |
|---|---|
| 앱 | Tauri 2, WKWebView(macOS) / WebView2(Windows) |
| Rust | rayon, walkdir, notify, portable-pty, rusqlite(bundled), encoding_rs, unicode-normalization, trash, fs4, arboard, windows-sys |
| 프론트 | Vite, TypeScript, xterm.js 6, CodeMirror 6 + @replit/codemirror-vim, marked + DOMPurify, highlight.js |
| 테스트 | cargo test (Rust 37개), vitest (11개) |

## 내려받기 · 설치

[Releases](https://github.com/hiwattc/rust_commander_launcher/releases)에서 받습니다.

| 플랫폼 | 파일 |
|---|---|
| Windows 10/11 (x64) | `filetree_<버전>_x64-setup.exe` — 사용자 단위 설치라 관리자 권한 불필요 |
| macOS (Apple Silicon) | `filetree_<버전>_aarch64.dmg` |
| macOS (Intel) | `filetree_<버전>_x64.dmg` |

Windows는 **WebView2 런타임**이 필요합니다. Windows 11과 업데이트된 Windows 10에는 이미 들어 있어 바로 설치됩니다. 없는 PC에서는 설치 중에 Microsoft에서 내려받으므로(인터넷 필요), 폐쇄망 PC라면 [WebView2 Evergreen Standalone 설치 파일](https://developer.microsoft.com/microsoft-edge/webview2/)을 먼저 설치하세요.

코드 서명이 되어 있지 않습니다.
- **macOS**: 처음 실행 때 "확인되지 않은 개발자" 경고가 나오면 `xattr -dr com.apple.quarantine /Applications/filetree.app` 후 실행하거나, 시스템 설정 › 개인정보 보호 및 보안에서 "그래도 열기".
- **Windows**: SmartScreen 경고에서 "추가 정보 → 실행".
- Java 디컴파일은 PC에 설치된 **Java 17 이상**으로 실행합니다(앱에 Java는 들어 있지 않음). JAVA_HOME·PATH·흔한 설치 폴더에서 자동으로 찾고, 없으면 [Eclipse Temurin](https://adoptium.net/) 등을 설치하거나 설정 › Java 경로에 지정하세요. 디컴파일러는 [Vineflower](https://github.com/Vineflower/vineflower) 1.12.0(Apache-2.0, `resources/VINEFLOWER-LICENSE.txt`)을 내장합니다.
- 전체 디스크 색인·용량 분석을 하려면 macOS에서 **전체 디스크 접근 권한**(시스템 설정 › 개인정보 보호 및 보안 › 전체 디스크 접근 권한)에 filetree를 추가하세요.

## 개발

```bash
npm install
npm run tauri dev        # 개발 실행 (vite 포트 1460)
npm run tauri build      # 배포 빌드 (macOS: .app/.dmg, Windows: NSIS 설치 파일)
```

확인 명령
- Rust: `cd src-tauri && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test --lib`
- 프론트: `npx tsc --noEmit && npx vitest run`

### Windows 빌드 (macOS에서 크로스 빌드)
`cargo-xwin` + Homebrew `llvm` + `nsis` 필요:
```bash
PATH=/opt/homebrew/opt/llvm/bin:$PATH npm run tauri build -- --runner cargo-xwin --target x86_64-pc-windows-msvc
```
결과물: `src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/filetree_<버전>_x64-setup.exe`

Windows 정적 검사: `cd src-tauri && PATH=/opt/homebrew/opt/llvm/bin:$PATH cargo xwin clippy --target x86_64-pc-windows-msvc --all-targets`

## CI/CD

| 워크플로 | 시점 | 하는 일 |
|---|---|---|
| [`ci.yml`](.github/workflows/ci.yml) | `main` 푸시, PR | macOS·Windows에서 tsc · vitest · vite build · cargo fmt · clippy(`-D warnings`) · cargo test |
| [`release.yml`](.github/workflows/release.yml) | `v*` 태그 푸시 (또는 수동 실행) | macOS(arm64·x64) `.dmg`, Windows x64 설치 파일 빌드 → SHA256 → GitHub Release 게시 |

### 릴리즈 하는 법
1. `package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`의 버전을 올립니다 (태그와 다르면 빌드가 멈춥니다).
2. (선택) 릴리즈 노트를 `docs/release-notes/v<버전>.md`에 씁니다. 없으면 커밋 기록으로 자동 생성.
3. 커밋 후 태그를 푸시합니다.
   ```bash
   git tag v0.1.1 && git push origin main v0.1.1
   ```
