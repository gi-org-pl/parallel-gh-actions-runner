FROM docker:29.9-cli@sha256:5e6baf67325a79f64ed3bed6863954d5e05d0f3d4e57cbdb14809346814bbfdb

COPY --chmod=755 job.sh /usr/local/bin/job.sh

ENTRYPOINT ["/usr/local/bin/job.sh"]
