# WebGOI — 항아리게임 (Getting Over It) 웹 버전

**Getting Over It with Bennett Foddy** 를 브라우저에서 바로 플레이할 수 있도록 구성한 GitHub Pages용 정적 사이트입니다.

- 배포 주소: <https://caffeinesongsari.github.io/WebGOI/>
- 폴더에 들어 있는 Windows용 실행 파일(`GettingOverIt.exe`)은 브라우저에서 실행할 수 없어, 공개된 **Unity WebGL 빌드 v1.7**(slqnt / breadbb 포팅)을 사용합니다. 원본 Windows 빌드와 zip은 저장소에 포함하지 않습니다(`.gitignore`).

## 플레이 방법

1. 페이지에 접속하면 첫 방문에 게임 데이터(약 660 MB)를 내려받아 브라우저 저장소(OPFS)에 보관합니다. 두 번째 방문부터는 다시 받지 않고 바로 시작합니다. (패치된 빌드로 올리면서 저장소 이름을 `goi-build-v2`로 올렸기 때문에, 이전 버전을 플레이했던 브라우저는 업데이트 후 한 번만 다시 받습니다. 이전 `goi-build-v1` 캐시는 자동 삭제됩니다.)
2. 준비가 끝나면 게임 화면을 클릭합니다. 첫 화면 왼쪽 아래의 국기는 언어 선택이며, **English(미국 국기, 첫 번째)** 를 권장합니다. 웹 빌드에 한글 글꼴이 없어 한국어 메뉴는 `■■■`처럼 깨집니다. (그래서 페이지에서 Unity가 감지하는 기본 언어를 English로 고정해 두었습니다.)
3. "What kind of pointer are you using?" 화면에서는 **Mouse**를 선택하세요.
4. 타이틀 메뉴에서 **New Game** 또는 **Continue**를 누르면 플레이가 시작됩니다. 게임 중 마우스 잠금은 화면을 클릭하면 걸리고, `Esc` 로 풀립니다.
5. 진행 상황은 플레이 중 약 1초마다 자동 저장되고, 다음 접속 때 **Continue** 로 이어서 할 수 있습니다. 우측 상단 **저장 데이터** 버튼에서 진행 상황 초기화 / 게임 데이터 캐시 삭제를 할 수 있습니다(두 번 눌러 확인).

> 마우스가 있는 데스크톱 **Chrome · Edge · Firefox** 최신 버전을 권장합니다. 첫 로딩·실행에는 여유 메모리 2 GB 이상이 필요할 수 있습니다. (`file://` 로는 동작하지 않으며 HTTP(S)로 열어야 합니다.)

## 저장 / 캐시 방식

모든 데이터는 **사용자의 브라우저에만** 저장되며 서버나 다른 사용자와 공유되지 않습니다.

| 항목 | 저장 위치 | 설명 |
| --- | --- | --- |
| 게임 데이터 (약 660 MB) | **OPFS** (`goi-build-v2/GettingOverIt.data`, `.wasm`) | 첫 방문에 34개 조각을 6개씩 병렬로 내려받아 OPFS에 기록한 뒤 하나로 합칩니다. 중간에 실패하면 받은 조각부터 이어받고, 완료 후 임시 조각은 삭제합니다. |
| 진행 상황(세이브) | **localStorage** (`goi-save-v1`) → 실행 시 **IndexedDB** PlayerPrefs | 아래 "세이브 브리지" 참고. |
| 설정(언어·마우스/트랙패드·해상도 등) | IndexedDB `/idbfs/<hash>/PlayerPrefs` | 게임(Unity)이 직접 저장합니다. |
| 기타 | IndexedDB `UnityCache` 등 | Unity 로더가 만드는 빈 캐시. |

### 세이브 브리지가 필요한 이유

업스트림 WebGL 포트의 `Saviour.SaveGameNow()` 는 직렬화한 SaveState XML 앞에 UTF-8 BOM이 붙은 상태로 `StartsWith("<?xml")` 검사를 해서 **매번 "malformed save" 로 실패**하고 `PlayerPrefs.SetString()` 까지 도달하지 못합니다. 즉, 이 빌드는 자체적으로 진행 상황을 저장하지 못합니다.

그래서 `assets/app.js` 가 다음을 수행합니다.

1. 실패할 때마다 콘솔에 찍히는 `malformed save: <?xml ... </SaveState>` 경고에서 **완전한 최신 SaveState XML** 을 추출해 `localStorage["goi-save-v1"]` 에 보관합니다(페이지 세션당 첫 저장은 항상 채택하므로, "New Game" 으로 번호가 초기화되어도 덮어씁니다).
2. 다음 실행 시 Unity가 시작되기 전에 IndexedDB의 `/idbfs/<hash>/PlayerPrefs` (Unity WebGL `UnityPrf` 바이너리)를 읽어 `SaveGame0`, `SaveGame1`, `NumSaves` 를 기록합니다. 그러면 타이틀 메뉴에 **Continue** 가 나타나고 세이브가 복원됩니다.
3. 게임을 완료해 `Game Done, deleting saves` 로그가 나오면 보관하던 세이브를 지웁니다.
4. **저장 데이터 → 진행 상황 초기화** 를 누르면 Unity를 종료한 뒤 해당 경로의 IndexedDB 키와 `goi-save-v1` 을 함께 삭제합니다(같은 `github.io` 오리진의 다른 Unity 게임 세이브는 건드리지 않음).

## 로컬 실행

```powershell
python -m http.server 8080
# 브라우저에서 http://localhost:8080/ 접속
```

빌드 파일이 없을 때 `Build/`·`TemplateData/` 를 다시 받으려면 (`pip install requests UnityPy` 필요):

```powershell
python tools/fetch_upstream_build.py   # 업스트림 원본 다운로드 후 patch_build.py 자동 실행
```

## 저장소 구성

```
index.html                 로딩 화면 · 게임 캔버스 · HUD · 데이터 관리 모달
assets/app.css             스타일
assets/app.js              OPFS 다운로드/병합, 진행률, Unity 부트, 세이브 브리지, 데이터 관리
Build/                     Unity WebGL 빌드 (조각 분할 + loader.js + framework.js, 약 660 MB)
TemplateData/              파비콘 등 Unity 템플릿 자산
tools/fetch_upstream_build.py  업스트림 원본 다운로더 (+ 패치 자동 실행)
tools/patch_build.py       ImpactBlur 흰 사각형 버그 패치 (data.unity3d 수정·재분할)
.nojekyll                  GitHub Pages Jekyll 비활성화
```

### `Build/` 가 조각으로 나뉜 이유

GitHub는 파일당 100 MB 제한이 있어(권장 50 MB 이하), 패치된 `GettingOverIt.data`(653,109,276 B)는 32조각(20,866,662 B × 31 + 마지막 6,242,754 B), `GettingOverIt.wasm`(39.5 MB)은 2조각으로 나뉘어 있습니다. 페이지가 조각을 OPFS에 내려받아 합친 뒤 file-backed Blob URL로 Unity에 넘깁니다.

## 알려진 시각적 제약과 패치

- **망치 타격 시 흰색 사각형 (수정됨)** — 업스트림 WebGL 빌드는 원작의 `Unlit/MotionBlurSprite` 셰이더가 쓰는 5개 임팩트 스프라이트 머티리얼을 텍스처 없는 `Particles/Standard Unlit`(불투명 흰색)으로 갖고 있어, 망치를 부딪칠 때마다 큰 흰 사각형이 그려졌습니다. `tools/patch_build.py` 가 `ImpactSprites` 의 `ImpactBlur` 컴포넌트에서 스프라이트 목록을 비워(5개 → 0개) 이 효과만 끕니다. 스파크·파편·먼지 파티클과 사운드는 그대로 동작합니다.
- **초반 암반 텍스처가 어색해 보이는 현상 (업스트림 한계)** — 시작 지점 암반의 머티리얼·텍스처(`SydSst11*`, `SydSst13`, `sandstone1` 등)는 PC 원작과 동일한 에셋입니다. 다만 업스트림 WebGL 포트는 원작의 볼류메트릭 포그·라이팅·후처리(색 보정/피사계 심도/모션 블러)를 렌더링하지 못해 하늘은 단색 청록, 암반은 밝고 평평하게 보입니다. 페이지 래퍼에서 복구할 수 없는 빌드 자체의 한계입니다.

## 배포 (GitHub Pages)

- 저장소: `CaffeineSongsari/WebGOI` (public)
- Pages 설정: `main` 브랜치 `/` 루트, `.nojekyll` 포함
- 배포 주소: <https://caffeinesongsari.github.io/WebGOI/>

## 출처 및 주의사항

- 업스트림 웹 빌드: [`genizy/web-port` — `getting-over-it`](https://github.com/genizy/web-port/tree/main/getting-over-it) (slqnt, breadbb 포팅 · Unity WebGL 2022.3.58f1 · 게임 v1.7). 공개적으로 배포된 **비공식** 포팅 빌드입니다.
- Getting Over It with Bennett Foddy © Bennett Foddy. 원본 게임과 에셋의 권리는 저작권자에게 있습니다. 이 저장소는 원본 게임을 보유한 사용자의 개인 호스팅 용도로 구성되었습니다.
- 무료 GitHub 계정의 공개 저장소에 올라가는 사이트이므로 제3자가 접근할 수 있고, 저작권자의 요청(DMCA 등)으로 저장소·Pages가 비공개 전환되거나 삭제될 수 있습니다.
- GitHub Pages 소프트 리밋: 게시 사이트 1 GB 이하 권장, 월 100 GB 대역폭. 첫 방문마다 약 660 MB를 받으므로 방문자가 많아지면 대역폭 제한에 걸릴 수 있습니다.
- 게임 데이터를 지우지 않고 유지하려면 브라우저의 사이트 데이터를 삭제하지 마세요. 시크릿(개인 정보 보호) 창에서는 저장소가 종료 시 사라지거나 OPFS가 제한될 수 있습니다.
