# Policy Bot 설계

작성일: 2026-07-30
상태: 설계 완료, 구현 전

## 목적

승인된 정책과 현재 backend·frontend 코드를 읽어 Teams 질문에 답하는 독립 서비스다. 정책 검토·수정·Push는 기존 `codex-error-analyzer`가 계속 소유한다.

## 결정

- `policy-bot-template`을 포크하지 않고 새 서비스로 구현한다. 템플릿에는 라이선스가 없으므로 코드는 복사하지 않고 Teams 연동 흐름만 참고한다.
- 정책·backend·frontend 원격 Git을 앱 전용 clone으로 관리한다. 다른 서비스의 working tree나 데이터 디렉터리를 공유하지 않는다.
- Codex SDK thread ID를 대화별로 저장하고 다음 질문에서 재개한다. 프로세스가 계속 살아 있어야 하는 구조로 만들지 않는다.
- Codex는 clone을 읽기만 한다. 정책 변경, commit, push, 코드 수정은 지원하지 않는다.
- 저장소 commit이 하나라도 바뀌면 기존 thread를 폐기하고 새 thread를 시작한다.
- 첫 버전은 단일 프로세스와 로컬 JSON 세션 저장소를 사용한다. 여러 replica가 필요할 때만 Redis나 DB로 바꾼다.

## 예정 구조

```text
policy-bot/
├── README.md
├── docs/
│   ├── architecture.md
│   ├── implementation-plan.md
│   └── operations.md
├── config/
│   └── projects.example.json
├── src/
│   ├── server.mjs
│   ├── teams.mjs
│   ├── codex.mjs
│   ├── repositories.mjs
│   └── sessions.mjs
├── test/
│   └── bot.test.mjs
├── Dockerfile
└── package.json
```

이번 변경은 문서만 만든다. 구현 단계에서 필요한 파일만 추가한다.

## 문서

- [아키텍처](docs/architecture.md)
- [구현 계획](docs/implementation-plan.md)
- [운영 기준](docs/operations.md)

## 기존 시스템과의 경계

| 기능 | 소유 서비스 |
| --- | --- |
| 정책 검토·편집·승인·Push | `codex-error-analyzer` |
| 정책·코드 기반 질의응답 | `policy-bot` |
| 원격 Git | 두 서비스가 공유하는 단일 원본 |
| 로컬 clone·세션·자격 증명 | 서비스별로 분리 |

기존 `codex-error-analyzer`의 `src/planning/repository-service.mjs`는 앱 전용 clone 패턴, `src/integrations/codex.mjs`는 Codex 실행·환경 격리·관측성의 참고 구현이다. 코드를 패키지처럼 직접 import하지 않는다.

## 외부 근거

- [Codex SDK](https://learn.chatgpt.com/docs/codex-sdk.md): 서버에서 thread 시작·연속 실행·thread ID 재개 지원
- [Codex MCP server](https://learn.chatgpt.com/docs/mcp-server.md): Agents SDK가 필요한 복합 오케스트레이션 대안. 첫 버전에는 사용하지 않는다.
