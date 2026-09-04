# Windows 배포 번들

이 폴더는 이미 Harbor에 push한 Policy Bot 이미지를 Windows Docker Desktop에서
실행하기 위한 파일만 담습니다. Dockerfile과 소스 코드는 Windows에 필요하지
않습니다.

## 준비

Docker Desktop을 Linux containers 모드로 실행하고, 이 폴더를 Windows 서버로
복사합니다. `.env.example`을 `.env`로 복사한 뒤 값을 수정합니다.

```powershell
Copy-Item .env.example .env
notepad .env
```

Harbor가 HTTP(`192.168.0.37:1388`)라면 Docker Desktop의 Docker Engine 설정에
아래 항목을 추가하고 Docker Desktop을 재시작합니다. 이미 HTTPS로 운영 중이면
이 단계가 필요 없습니다.

```json
{
  "insecure-registries": ["192.168.0.37:1388"]
}
```

Robot Account의 Pull·Push 권한으로 로그인합니다. 토큰은 이 대화나 파일에
기록하지 말고 Docker credential store에 저장합니다.

```powershell
docker login 192.168.0.37:1388
```

## 실행

```powershell
.\start.ps1
```

PowerShell 실행 정책으로 `.ps1` 직접 실행이 막히면 `start.cmd`를 실행합니다.

관리자 화면은 `http://127.0.0.1:5051/admin`에서 열고, 새 Windows 볼륨에
Teams 앱·Codex 계정·Git source·공개 endpoint를 설정합니다. 같은 Windows
호스트에서 `codex-error-analyzer`가 host `3978`을 사용하므로 이 번들의
기본 host port는 `3979`입니다. Teams endpoint는 host `3979` 앞에 별도
tunnel/reverse proxy를 연결합니다.

## 업데이트·중지

새 이미지를 배포할 때 `.env`의 `POLICY_BOT_IMAGE` 태그를 바꾸고 다시 실행합니다.

```powershell
.\start.ps1
```

```powershell
.\stop.ps1
```

`docker compose down -v`는 설정 DB·대화 기록·Codex 로그인 volume을 삭제하므로
초기화가 목적일 때만 사용합니다.
