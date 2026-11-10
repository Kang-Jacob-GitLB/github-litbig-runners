# Z840C 1회용(JIT) 러너 이미지 — GitHub-hosted ubuntu-latest 처럼 job 마다 새 컨테이너로 뜬다.
# 러너 바이너리는 이미지가 아니라 호스트의 슬롯 디렉터리(같은 절대경로로 마운트)에서 실행한다.
# container: job 이 docker.sock 으로 형제 컨테이너를 만들 때 _work·externals 경로가 호스트에서도 같아야 하기 때문이다.
FROM ghcr.io/actions/actions-runner:latest
USER root
# apt 서버를 국내 미러로 — 해외 기본 서버(archive·security.ubuntu.com)가 느리거나 응답하지 않아 job 의
# `apt-get update` 가 37초~7분 걸렸다(2026-11-10, 미러 3초). job 안의 apt 도 이 설정을 따른다.
# 맨 앞에 두어 아래 apt 층들도 미러로 받는다(이미지를 처음부터 빌드할 때 빠르다).
RUN sed -i 's#http://archive.ubuntu.com/ubuntu/#http://mirror.kakao.com/ubuntu/#; s#http://security.ubuntu.com/ubuntu/#http://mirror.kakao.com/ubuntu/#' \
      /etc/apt/sources.list.d/ubuntu.sources
# 호스트 슬롯 디렉터리 소유자(jacob, uid/gid 1004)와 맞춘다.
RUN groupmod -g 1004 runner && usermod -u 1004 runner && chown -R runner:runner /home/runner
# hosted 러너(actions/runner-images Ubuntu 24.04)의 «Installed apt packages» 중 빌드·스크립트에 쓰이는 것과
# 공통 빌드 도구를 미리 넣는다. 언어별 버전은 setup-* action 이 RUNNER_TOOL_CACHE(호스트 공용)에 받는다.
# 뺀 것: 컨테이너에서 의미 없는 서비스류(haveged·pollinate·systemd-coredump·sphinxsearch)·mediainfo·이모지 폰트·
#        mercurial·rpm·ftp·telnet. 대형 런타임(Java·.NET·Android·브라우저·클라우드 CLI)은 넣지 않는다.
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential python3 python3-pip python3-venv python-is-python3 \
      unzip zip wget xz-utils zstd rsync openssh-client file locales tzdata \
      acl aria2 autoconf automake bison brotli dnsutils fakeroot flex gnupg2 iproute2 iputils-ping \
      libicu-dev libnss3-tools libsqlite3-dev libssl-dev libtool libyaml-dev lz4 m4 net-tools netcat-openbsd \
      p7zip-full parallel patchelf pigz pkg-config shellcheck sqlite3 ssh sshpass swig texinfo time tk tree \
      upx-ucl xvfb zsync \
      cmake ninja-build meson ccache \
    && rm -rf /var/lib/apt/lists/*
# Node.js LTS(hosted 기본 런타임)·yq
RUN curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
    && apt-get install -y --no-install-recommends nodejs && rm -rf /var/lib/apt/lists/* \
    && wget -qO /usr/local/bin/yq https://github.com/mikefarah/yq/releases/latest/download/yq_linux_amd64 \
    && chmod +x /usr/local/bin/yq
# GitHub CLI·git-lfs — hosted 러너 기본 도구. 공용 빌드가 `gh release download` 로 SDK 를 받고,
# meson wrap 이 받는 lbsvm 이 LFS 를 쓴다(없으면 헤더가 LFS 포인터로 남아 컴파일이 깨진다).
RUN install -d -m 0755 /etc/apt/keyrings \
    && wget -qO /etc/apt/keyrings/githubcli-archive-keyring.gpg https://cli.github.com/packages/githubcli-archive-keyring.gpg \
    && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update && apt-get install -y --no-install-recommends gh git-lfs \
    && git lfs install --system \
    && rm -rf /var/lib/apt/lists/*
# hosted 러너처럼 /opt 에 쓸 수 있게 한다 — 공용 빌드(derived-build)가 actions/cache 로 SDK 를 /opt/rockchip-sdk 에 푼다.
RUN chown runner:runner /opt
USER runner
# 자주 쓰는 패키지는 미리 넣는다 — job 마다 받아 풀고(~150MB 쓰기) 지우는 일을 없앤다.
#   qemu-user-static: s3000abr Build(build / build)가 매번 설치
# 맨 끝 층이라 패키지를 더할 때 앞 층(apt 708MB·nodejs·gh) 캐시를 그대로 쓴다.
USER root
RUN apt-get update && apt-get install -y --no-install-recommends qemu-user-static \
    && rm -rf /var/lib/apt/lists/*
USER runner
