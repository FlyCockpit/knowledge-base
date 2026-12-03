class Kb < Formula
  desc "Knowledge-base CLI and local MCP server"
  homepage "https://github.com/FlyCockpit/knowledge-base"
  version "1.0.0"
  license "Apache-2.0"

  on_macos do
    on_arm do
      url "https://github.com/FlyCockpit/knowledge-base/releases/download/v1.0.0/kb-aarch64-apple-darwin.tar.xz"
      sha256 "570d9112f115759422eda47fc78100abc7478c0628406f832ac37b081fb2ecbe"
    end
    on_intel do
      url "https://github.com/FlyCockpit/knowledge-base/releases/download/v1.0.0/kb-x86_64-apple-darwin.tar.xz"
      sha256 "ae6f331d1ec64217ba27b390fce37442bf1f0ff6d3c056d78ff40677f0018899"
    end
  end

  on_linux do
    on_arm do
      url "https://github.com/FlyCockpit/knowledge-base/releases/download/v1.0.0/kb-aarch64-unknown-linux-musl.tar.xz"
      sha256 "f0bed7f3f2f3f030370a50946dd9a8d8d74635cc053decd3302fdc38d7bc56f3"
    end
    on_intel do
      url "https://github.com/FlyCockpit/knowledge-base/releases/download/v1.0.0/kb-x86_64-unknown-linux-musl.tar.xz"
      sha256 "5c300e1dc7f58cd0bb73fa3944165601b26ea2cc5ab57e38919c816ce9dcf362"
    end
  end

  def install
    bin.install "kb"
  end

  def caveats
    <<~EOS
      Sign this machine in to your knowledge-base server (you approve it in the browser):
        kb login --server https://<your kb server>
      Your server's Settings -> MCP access also shows an installer for the
      kb release that matches that server.
    EOS
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/kb --version")
  end
end
