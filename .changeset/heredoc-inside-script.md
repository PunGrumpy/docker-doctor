---
"@docker-doctor/cli": patch
---

The rules that read the commands of a `RUN` leave the text of a heredoc inside a script alone, as in `cat > /app/run.sh <<'EOF'` within a `RUN <<END`. Of a heredoc whose name has no quote, they read the `$( )` in the text, since a shell runs it. A heredoc that a shell runs, such as `bash -e <<EOF`, is still read, and so is every command behind the line that closes the heredoc.
