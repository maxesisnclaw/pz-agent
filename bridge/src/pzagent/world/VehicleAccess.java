package pzagent.world;

import zombie.characters.IsoPlayer;
import zombie.iso.IsoGridSquare;
import zombie.vehicles.BaseVehicle;
import zombie.vehicles.VehicleDoor;
import zombie.vehicles.VehiclePart;

/**
 * Which door guards a vehicle container and whether it is locked, mirroring the game's own access rules
 * ({@code Vehicles.ContainerAccess.*} in Vehicles.lua): the trunk bed needs the trunk door open, the glove box needs
 * the front-right door open, a seat needs its passenger door open.
 */
public final class VehicleAccess {
    private static final String[] TRUNK_DOORS = {"TrunkDoor", "DoorRear", "TrunkDoorOpened"};

    public record Info(VehiclePart doorPart, boolean locked, boolean doorOpen, boolean accessibleNow) { }

    private VehicleAccess() { }

    /** The part whose door has to be open before the container can be used, or null when there is none. */
    public static VehiclePart doorFor(BaseVehicle vehicle, VehiclePart part) {
        String id = part.getId();
        if ("TruckBed".equals(id)) {
            for (String name : TRUNK_DOORS) {
                VehiclePart door = vehicle.getParts().getPartById(name);
                if (door != null) {
                    return door;
                }
            }
            return null;
        }
        if ("GloveBox".equals(id)) {
            return vehicle.getParts().getPartById("DoorFrontRight");
        }
        int seat = part.getContainerSeatNumber();
        return seat >= 0 ? vehicle.getPassengerDoor(seat) : null;
    }

    public static Info of(IsoPlayer player, BaseVehicle vehicle, VehiclePart part) {
        VehiclePart doorPart = doorFor(vehicle, part);
        VehicleDoor door = doorPart == null ? null : doorPart.getDoor();
        boolean installed = doorPart != null && door != null && doorPart.getInventoryItem() != null;
        boolean open = !installed || door.isOpen();
        boolean locked = installed && !open && door.isLocked();
        if ("TruckBed".equals(part.getId()) && vehicle.isTrunkLocked() && !open) {
            locked = true;
        }
        boolean accessible = vehicle.canAccessContainer(part.getIndex(), player);
        return new Info(doorPart, locked, open, accessible);
    }

    /** The tile a character stands on to use this container (falls back to the vehicle's own tile). */
    public static IsoGridSquare interactionSquare(BaseVehicle vehicle, VehiclePart part) {
        String area = part.getArea();
        IsoGridSquare square = area == null ? null : vehicle.getSquareForArea(area);
        return square != null ? square : vehicle.getSquare();
    }
}
