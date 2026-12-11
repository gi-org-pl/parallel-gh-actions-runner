FROM docker:29.10-cli@sha256:4e60c31615e83523afbb59773b25d055c0da9edcd5f80a4c6a6eebad49de1a25

COPY --chmod=755 job.sh /usr/local/bin/job.sh
COPY --from=runner --chmod=755 request-action-archives.sh /usr/local/bin/request-action-archives.sh
COPY --from=runner --chmod=755 request-images.sh /usr/local/bin/request-images.sh
COPY --from=runner --chmod=755 load-cached-images.sh /usr/local/bin/load-cached-images.sh
COPY --from=runner --chmod=755 job-completed.sh /usr/local/bin/job-completed.sh

ENTRYPOINT ["/usr/local/bin/job.sh"]
