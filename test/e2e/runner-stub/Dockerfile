FROM docker:29.10-cli@sha256:cc8dfc3346c62e18fef4a763004e6a4a09edbe23c2796b5a531bc416fea27439

COPY --chmod=755 job.sh /usr/local/bin/job.sh
COPY --from=runner --chmod=755 request-action-archives.sh /usr/local/bin/request-action-archives.sh
COPY --from=runner --chmod=755 request-images.sh /usr/local/bin/request-images.sh
COPY --from=runner --chmod=755 load-cached-images.sh /usr/local/bin/load-cached-images.sh
COPY --from=runner --chmod=755 job-completed.sh /usr/local/bin/job-completed.sh

ENTRYPOINT ["/usr/local/bin/job.sh"]
