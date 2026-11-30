package pzagent.perception;

/**
 * The survival day the way a viewer counts it: the day of the game calendar, not 24 hours since the world started. A world starts
 * on 9 July 1993 around 09:00; that whole date is day 1 and the first stroke of midnight makes it day 2 ("游戏第 2 天"), however
 * early in the morning the clock then is (soak-v2 wrote "day 1" at 06:28 on 10 July).
 *
 * <p>Input is {@code GameTime.getWorldAgeHours()}, which counts from 07:00 of the start day (the engine adds a night every time
 * the clock passes 07:00, and the hours before 07:00 count as the end of the previous 24-hour block): adding the 7 hours gives
 * hours since midnight of the start day.
 */
public final class CalendarDay {
    private CalendarDay() { }

    public static int of(double worldAgeHours) {
        return (int) Math.floor((worldAgeHours + 7.0) / 24.0) + 1;
    }
}
