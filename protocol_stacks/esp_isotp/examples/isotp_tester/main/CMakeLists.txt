idf_component_register(
    SRCS "isotp_tester_main.c"
    INCLUDE_DIRS "."
    PRIV_REQUIRES esp_driver_twai esp_timer
)
