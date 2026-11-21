# filetree

2패널 파일 탐색기. Tauri v2 + Rust + Vite/TypeScript(vanilla). 대상 Windows·macOS. 계획은 `docs/PLAN.md`.

## 규칙
- 파일 시스템 작업은 전부 Rust(`src-tauri/src`)에서. 프론트는 표시·흐름만.
- 에러는 `AppError { user_message(한국어), detail }`.
- OS별 코드는 `cfg`로만 분기, 한쪽 전용 기능 금지.
- 색은 `src/themes.ts` 시드에서 파생된 CSS 변수만 사용, 크기는 `em`(글꼴 크기 확대에 따라감).
- CDN·외부 네트워크 리소스 금지 (글꼴·아이콘 번들).

## 확인 명령
- `cd src-tauri && cargo clippy --all-targets && cargo test --lib`
- `npx tsc --noEmit && npx vitest run`
- Windows: `cd src-tauri && PATH=/opt/homebrew/opt/llvm/bin:$PATH cargo xwin clippy --target x86_64-pc-windows-msvc --all-targets` (설치 파일은 README 참고)
